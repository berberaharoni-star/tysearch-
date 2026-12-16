const path = require("path");
const express = require("express");

// Load .env from the same folder as this file, no matter where you run node from
require("dotenv").config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.YOUTUBE_API_KEY;

console.log("API key loaded:", Boolean(API_KEY));

// Basic protection for a public site: each visitor gets a limited number of
// API requests per minute, so nobody can use up your daily YouTube quota.
app.set("trust proxy", 1); // needed behind Render, Railway, etc.

const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE) || 30;
const visitors = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of visitors) {
    if (now > entry.resetAt) visitors.delete(ip);
  }
}, 60 * 1000).unref();

app.use("/api", (req, res, next) => {
  const now = Date.now();
  let entry = visitors.get(req.ip);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 60 * 1000 };
    visitors.set(req.ip, entry);
  }

  entry.count++;

  if (entry.count > RATE_LIMIT) {
    return res.status(429).json({
      error: "Too many requests. Please wait a minute and try again."
    });
  }

  next();
});

app.get("/api/youtube", async (req, res) => {
  const query = String(req.query.q || "").trim();

  if (!query) {
    return res.status(400).json({ error: "Missing search query" });
  }

  if (!API_KEY) {
    return res.status(500).json({
      error: "YOUTUBE_API_KEY is not set. Is your file named .env?"
    });
  }

  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.search = new URLSearchParams({
    part: "snippet",
    q: query,
    type: "video",
    maxResults: "10",
    key: API_KEY
  });

  try {
    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok) {
      // This is the line that tells you what is really wrong
      console.error(
        "YouTube API error:",
        response.status,
        data.error?.message || data
      );
      return res.status(response.status).json({
        error: data.error?.message || "YouTube API error"
      });
    }

    const items = data.items || [];

    // Durations tell us which results are Shorts (60 seconds or less)
    try {
      const ids = items.map(item => item.id?.videoId).filter(Boolean).join(",");

      if (ids) {
        const videosUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
        videosUrl.search = new URLSearchParams({
          part: "contentDetails",
          id: ids,
          key: API_KEY
        });

        const videosResponse = await fetch(videosUrl);
        const videosData = await videosResponse.json();

        if (videosResponse.ok) {
          const seconds = {};
          for (const v of videosData.items || []) {
            seconds[v.id] = durationSeconds(v.contentDetails?.duration);
          }
          await Promise.all(items.map(async item => {
            const id = item.id?.videoId;
            item.isShort = await isShortVideo(id, seconds[id] ?? Infinity);
          }));
        }
      }
    } catch (error) {
      console.error("Could not load video durations:", error);
    }

    res.json(items);
  } catch (error) {
    console.error("Request to YouTube failed:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// Popular videos for the YouTube home view (costs only 1 quota unit)
app.get("/api/youtube/trending", async (req, res) => {
  if (!API_KEY) {
    return res.status(500).json({
      error: "YOUTUBE_API_KEY is not set. Is your file named .env?"
    });
  }

  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.search = new URLSearchParams({
    part: "snippet,contentDetails,statistics",
    chart: "mostPopular",
    regionCode: process.env.YOUTUBE_REGION || "US",
    maxResults: "12",
    key: API_KEY
  });

  try {
    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok) {
      console.error(
        "YouTube API error:",
        response.status,
        data.error?.message || data
      );
      return res.status(response.status).json({
        error: data.error?.message || "YouTube API error"
      });
    }

    const items = data.items || [];

    // Channel profile pictures (one extra request, 1 quota unit)
    try {
      const ids = [...new Set(items.map(v => v.snippet.channelId))].join(",");
      const channelUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
      channelUrl.search = new URLSearchParams({
        part: "snippet",
        id: ids,
        maxResults: "50",
        key: API_KEY
      });

      const channelResponse = await fetch(channelUrl);
      const channelData = await channelResponse.json();

      if (channelResponse.ok) {
        const avatars = {};
        for (const c of channelData.items || []) {
          avatars[c.id] = c.snippet.thumbnails?.default?.url || "";
        }
        items.forEach(v => {
          v.channelThumb = avatars[v.snippet.channelId] || "";
        });
      }
    } catch (error) {
      console.error("Could not load channel pictures:", error);
    }

    items.forEach(v => {
      v.isShort = durationSeconds(v.contentDetails?.duration) <= 60;
    });

    res.json(items);
  } catch (error) {
    console.error("Request to YouTube failed:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// Is this video a real Short? Short-form videos run up to 3 minutes, so we
// ask YouTube: /shorts/ID loads for a Short and redirects to /watch otherwise.
// If that check fails, fall back to "60 seconds or less".
async function isShortVideo(id, seconds) {
  if (!id || !(seconds <= 180)) return false;

  try {
    const response = await fetch("https://www.youtube.com/shorts/" + id, {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(3000)
    });

    if (response.status === 200) return true;

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") || "";
      if (location.includes("/watch")) return false;
    }
  } catch {}

  return seconds <= 60;
}

// Shorts feed: search for short videos, keep the ones up to 3 minutes.
// Results are cached for 10 minutes because a search costs 100 quota units.
const shortsCache = new Map();

function durationSeconds(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || "");
  if (!m) return Infinity;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

app.get("/api/youtube/shorts", async (req, res) => {
  if (!API_KEY) {
    return res.status(500).json({
      error: "YOUTUBE_API_KEY is not set. Is your file named .env?"
    });
  }

  const q = String(req.query.q || "#shorts").slice(0, 100);
  const pageToken = String(req.query.pageToken || "");
  const cacheKey = q + "|" + pageToken;
  const hit = shortsCache.get(cacheKey);

  if (hit && Date.now() - hit.time < 10 * 60 * 1000) {
    return res.json(hit.data);
  }

  try {
    const searchUrl = new URL("https://www.googleapis.com/youtube/v3/search");
    const params = {
      part: "snippet",
      q,
      type: "video",
      videoDuration: "short",
      videoEmbeddable: "true",
      maxResults: "15",
      key: API_KEY
    };
    if (pageToken) params.pageToken = pageToken;
    searchUrl.search = new URLSearchParams(params);

    const searchResponse = await fetch(searchUrl);
    const searchData = await searchResponse.json();

    if (!searchResponse.ok) {
      console.error("YouTube API error:", searchResponse.status,
        searchData.error?.message || searchData);
      return res.status(searchResponse.status).json({
        error: searchData.error?.message || "YouTube API error"
      });
    }

    const ids = (searchData.items || [])
      .map(item => item.id?.videoId)
      .filter(Boolean);

    let items = [];

    if (ids.length) {
      const videosUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
      videosUrl.search = new URLSearchParams({
        part: "snippet,contentDetails",
        id: ids.join(","),
        key: API_KEY
      });

      const videosResponse = await fetch(videosUrl);
      const videosData = await videosResponse.json();

      if (videosResponse.ok) {
        items = (videosData.items || []).filter(
          v => durationSeconds(v.contentDetails?.duration) <= 180
        );
      }
    }

    const data = { items, nextPageToken: searchData.nextPageToken || "" };
    shortsCache.set(cacheKey, { time: Date.now(), data });
    res.json(data);
  } catch (error) {
    console.error("Request to YouTube failed:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// Serve only the page itself, not the whole project folder
app.get("/", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
