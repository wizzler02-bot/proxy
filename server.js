const express = require('express');
const axios = require('axios');
const NodeCache = require('node-cache');
const winston = require('winston');
const cors = require('cors');
const morgan = require('morgan');
const { Parser } = require('m3u8-parser');

// Initialize Express app
const app = express();
const PORT = process.env.PORT || 3000;

// Configure logging
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'proxy.log' })
  ]
});

// Configure cache
const cache = new NodeCache({
  stdTTL: 300, // 5 minutes default TTL
  checkperiod: 60, // Check for expired items every minute
  useClones: false
});

// Middleware
app.use(cors());
app.use(morgan('combined', { stream: { write: message => logger.info(message.trim()) } }));

// Rate limiting middleware
const rateLimit = (req, res, next) => {
  const ip = req.ip;
  const windowMs = 60000; // 1 minute
  const maxRequests = 100;
  
  const requestCounts = cache.get(ip) || { count: 0, firstRequest: Date.now() };
  
  if (Date.now() - requestCounts.firstRequest > windowMs) {
    // Reset counter if window has passed
    requestCounts.count = 1;
    requestCounts.firstRequest = Date.now();
  } else {
    requestCounts.count++;
  }
  
  cache.set(ip, requestCounts);
  
  if (requestCounts.count > maxRequests) {
    logger.warn(`Rate limit exceeded for IP: ${ip}`);
    return res.status(429).json({ error: 'Too many requests, please try again later' });
  }
  
  next();
};

// Apply rate limiting to all routes
app.use(rateLimit);

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Proxy endpoint for m3u8 playlists
app.get('/proxy', async (req, res) => {
  try {
    const { url } = req.query;
    
    if (!url) {
      return res.status(400).json({ error: 'Missing URL parameter' });
    }

    // Check cache first
    const cacheKey = `playlist:${url}`;
    const cached = cache.get(cacheKey);
    
    if (cached) {
      logger.debug(`Serving from cache: ${url}`);
      res.set('X-Cache', 'HIT');
      return res.type('application/vnd.apple.mpegurl').send(cached);
    }

    // Fetch the m3u8 playlist
    logger.info(`Fetching playlist: ${url}`);
    const response = await axios.get(url, {
      responseType: 'text',
      timeout: 10000, // 10 seconds timeout
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/x-mpegURL, application/vnd.apple.mpegurl, */*',
      }
    });

    if (!response.data) {
      throw new Error('Empty response from server');
    }

    // Parse and modify the playlist
    const modifiedPlaylist = await processPlaylist(response.data, url);
    
    // Cache the modified playlist
    cache.set(cacheKey, modifiedPlaylist, 300); // Cache for 5 minutes
    
    res.set('X-Cache', 'MISS');
    res.type('application/vnd.apple.mpegurl').send(modifiedPlaylist);
    
  } catch (error) {
    logger.error(`Error processing request: ${error.message}`, { 
      url: req.originalUrl,
      error: error.message,
      stack: error.stack 
    });
    
    res.status(500).json({ 
      error: 'Failed to process request',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Process m3u8 playlist and modify segment URLs
async function processPlaylist(playlist, baseUrl) {
  const base = new URL(baseUrl);
  const lines = playlist.split('\n');
  const modifiedLines = [];
  
  for (const line of lines) {
    if (line.trim() === '' || line.startsWith('#')) {
      modifiedLines.push(line);
      continue;
    }
    
    try {
      // Handle relative URLs
      const segmentUrl = new URL(line, base.href);
      const proxyUrl = `/segment?url=${encodeURIComponent(segmentUrl.href)}`;
      modifiedLines.push(proxyUrl);
    } catch (error) {
      // If URL parsing fails, keep the original line
      modifiedLines.push(line);
    }
  }
  
  return modifiedLines.join('\n');
}

// Proxy endpoint for segments
app.get('/segment', async (req, res) => {
  try {
    const { url } = req.query;
    
    if (!url) {
      return res.status(400).json({ error: 'Missing URL parameter' });
    }
    
    // Check cache first
    const cacheKey = `segment:${url}`;
    const cached = cache.get(cacheKey);
    
    if (cached) {
      logger.debug(`Serving segment from cache: ${url}`);
      res.set('X-Cache', 'HIT');
      return res.type('video/MP2T').send(cached);
    }
    
    // Fetch the segment
    logger.debug(`Fetching segment: ${url}`);
    const response = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 30000, // 30 seconds timeout for segments
      headers: {
        'Referer': new URL(url).origin,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    
    // Cache the segment if it's small enough (under 5MB)
    const segmentData = response.data;
    if (segmentData.length < 5 * 1024 * 1024) {
      cache.set(cacheKey, segmentData, 3600); // Cache for 1 hour
    }
    
    res.set('X-Cache', 'MISS');
    res.type('video/MP2T').send(segmentData);
    
  } catch (error) {
    logger.error(`Error fetching segment: ${error.message}`, { 
      url: req.originalUrl,
      error: error.message,
      stack: error.stack 
    });
    
    res.status(500).json({ 
      error: 'Failed to fetch segment',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Start the server
app.listen(PORT, () => {
  logger.info(`M3U8 Proxy Server running on port ${PORT}`);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);n  process.exit(1);
});
