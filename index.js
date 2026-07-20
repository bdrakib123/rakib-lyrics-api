const express = require("express");
const { findLyrics } = require("./lyrics");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors());

// Serve frontend
app.use(express.static("frontend"));

// Decode + as space in path params
app.use("/v1", (req, res, next) => {
  req.url = req.url.replace(/\+/g, "%20");
  next();
});

const GARBAGE = new Set([
  "artist",
  "title",
  "unknown",
  "undefined",
  "null",
  "no song playing",
  "_",
  "",
]);

app.get("/v1/:artist/:title", async (req, res) => {
  const { artist, title } = req.params;

  if (!artist || !title) {
    return res.status(400).json({
      error: "Artist or title missing"
    });
  }

  if (
    GARBAGE.has(artist.toLowerCase()) ||
    GARBAGE.has(title.toLowerCase())
  ) {
    return res.status(400).json({
      error: "Invalid artist or title"
    });
  }

  try {
    const lyrics = await findLyrics(title, artist);
    res.json({ lyrics });
  } catch (err) {
    res.status(404).json({
      error: "No lyrics found"
    });
  }
});

app.get("/suggest/:term", async (req, res) => {
  try {
    const response = await fetch(
      `https://api.deezer.com/search?limit=15&q=${encodeURIComponent(req.params.term)}`
    );

    const results = await response.json();
    res.json(results);
  } catch (err) {
    res.status(500).json({
      error: "Failed to fetch suggestions"
    });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 lyrics.ovh API running on port ${PORT}`);
});
