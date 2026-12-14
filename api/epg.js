const zlib = require('zlib');

const CONFIG = {
  jsonEpgUrl: [
    'https://github.com',
    'Monteir0N',
    'epgshare01-slim',
    'raw',
    'refs',
    'heads',
    'main',
    'epg.json.gz'
  ].join('/'),
  daysPast: 1,
  daysFuture: 0
};

module.exports = async (req, res) => {
  try {
    const playlistUrl = req.query.playlist;

    if (!playlistUrl) {
      return res.status(400).json({ 
        error: 'Missing playlist parameter',
        usage: '?playlist=YOUR_PLAYLIST_URL'
      });
    }

    console.log('Starting EPG build from JSON...');
    console.log(`Playlist URL: ${playlistUrl}`);

    // Maps normalizedKey -> Set of original M3U tvg-ids
    const m3uIdMap = await extractTvgIds(playlistUrl);
    console.log(`Found ${m3uIdMap.size} unique normalized tvg-ids`);

    if (m3uIdMap.size === 0) {
      return res.status(400).json({
        error: 'No tvg-id attributes found in playlist (or playlist returned empty)',
        playlistUrl
      });
    }

    const epgData = await downloadAndParseJson(CONFIG.jsonEpgUrl);

    if (!epgData || !epgData.v) {
      return res.status(500).json({ error: 'Invalid EPG data format' });
    }

    const { xml: epgXml, stats } = buildEpgFromJson(epgData, m3uIdMap);
    console.log('Built filtered EPG');

    if (req.query.debug === '1') {
      return res.status(200).json({
        stats,
        m3uUniqueNormalizedCount: m3uIdMap.size,
        sampleM3uNormalized: Array.from(m3uIdMap.entries()).slice(0, 10).map(([k, v]) => ({ key: k, originalIds: Array.from(v) })),
        sampleEpgNormalized: (epgData.c || []).slice(0, 10).map(c => ({ original: c.i, key: normalizeChannelKey(c.i) })),
        xmlPreview: epgXml.slice(0, 1500)
      });
    }

    const compressed = zlib.gzipSync(epgXml);

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', 'attachment; filename="epg.xml.gz"');
    res.send(compressed);

  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: error.message });
  }
};

// Turns both "MBC.1.HD.ae" and "mbc1.ae@hd" into "mbc1|ae"
function normalizeChannelKey(id) {
  if (!id) return '';
  // Remove @sd, @hd, @fhd, etc.
  let clean = id.trim().toLowerCase().split('@')[0];
  const parts = clean.split('.');
  
  // Extract 2-3 letter country code if present at the end (e.g., .pt, .ae, .uk, .us)
  let country = '';
  if (parts.length > 1 && /^[a-z]{2,3}$/.test(parts[parts.length - 1])) {
    country = parts.pop();
  }

  // Remove quality tags and non-alphanumeric characters from channel name
  const name = parts
    .filter(p => !['hd', 'sd', 'fhd', 'uhd', '4k', 'hevc', 'h265'].includes(p))
    .join('')
    .replace(/[^a-z0-9]/g, '');

  return country ? `${name}|${country}` : name;
}

async function extractTvgIds(url) {
  const content = await fetchUrl(url);
  const idMap = new Map();
  const regex = /tvg-id="([^"]+)"/gi;
  let match;

  while ((match = regex.exec(content)) !== null) {
    const rawId = match[1] ? match[1].trim() : '';
    if (!rawId) continue;

    const key = normalizeChannelKey(rawId);
    if (!key) continue;

    if (!idMap.has(key)) idMap.set(key, new Set());
    idMap.get(key).add(rawId);
  }

  return idMap;
}

async function downloadAndParseJson(url) {
  console.log('Downloading JSON EPG...');

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    redirect: 'follow'
  });

  if (!response.ok) {
    throw new Error(`Failed to download EPG: HTTP ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const isGzipped = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  const jsonBuffer = isGzipped ? zlib.gunzipSync(buffer) : buffer;

  const jsonText = jsonBuffer.toString('utf-8');
  console.log(`Loaded JSON: ${(jsonText.length / 1024 / 1024).toFixed(1)} MB`);

  return JSON.parse(jsonText);
}

function buildEpgFromJson(epgData, m3uIdMap) {
  const output = ['<?xml version="1.0" encoding="utf-8"?>', '<tv>'];
  const seenChannels = new Set();
  const seenProgrammes = new Set();

  let stats = { channels: 0, programmes: 0, filtered: 0 };
  const stringPool = epgData.sp || [];

  // Cache normalized keys for the string pool so we don't recompute 1.6 million times
  const poolKeyCache = new Array(stringPool.length);
  for (let i = 0; i < stringPool.length; i++) {
    const key = normalizeChannelKey(stringPool[i]);
    poolKeyCache[i] = m3uIdMap.has(key) ? key : null;
  }

  if (epgData.c && Array.isArray(epgData.c)) {
    for (const channel of epgData.c) {
      const epgChannelId = channel.i;
      if (!epgChannelId) continue;

      const key = normalizeChannelKey(epgChannelId);
      const matchedM3uIds = m3uIdMap.get(key);
      if (!matchedM3uIds) continue;

      // Output a <channel> entry for each matching M3U tvg-id (e.g., both @sd and @hd)
      for (const m3uId of matchedM3uIds) {
        if (seenChannels.has(m3uId)) continue;
        seenChannels.add(m3uId);

        let xml = `<channel id="${safeEscapeXml(m3uId)}">`;
        if (channel.n) xml += `<display-name>${safeEscapeXml(channel.n)}</display-name>`;
        if (channel.ic) xml += `<icon src="${safeEscapeXml(channel.ic)}" />`;
        xml += `</channel>`;

        output.push(`  ${xml}`);
        stats.channels++;
      }
    }
  }

  console.log(`Added ${stats.channels} channels, now processing programmes...`);

  const now = Date.now();
  const pastCutoff = now - (CONFIG.daysPast * 24 * 60 * 60 * 1000);

  if (epgData.p && Array.isArray(epgData.p)) {
    for (const prog of epgData.p) {
      const channelIdx = prog[0];
      const matchedKey = poolKeyCache[channelIdx];

      if (!matchedKey) {
        stats.filtered++;
        continue;
      }

      const start = prog[1];
      const stop = prog[2];

      if (CONFIG.daysPast > 0 && stop) {
        const stopDate = parseXmltvTime(stop);
        if (stopDate && stopDate.getTime() < pastCutoff) {
          stats.filtered++;
          continue;
        }
      }

      const title = prog[3];
      const subtitle = prog[4] || null;
      const desc = prog[5] || null;
      const matchedM3uIds = m3uIdMap.get(matchedKey);

      for (const m3uId of matchedM3uIds) {
        const progKey = `${m3uId}_${start}_${stop}`;
        if (seenProgrammes.has(progKey)) continue;
        seenProgrammes.add(progKey);

        let xml = `<programme channel="${safeEscapeXml(m3uId)}" start="${start} +0000" stop="${stop} +0000">`;
        if (title) xml += `<title>${safeEscapeXml(title)}</title>`;
        if (subtitle) xml += `<sub-title>${safeEscapeXml(subtitle)}</sub-title>`;
        if (desc) xml += `<desc>${safeEscapeXml(desc)}</desc>`;
        xml += `</programme>`;

        output.push(`  ${xml}`);
        stats.programmes++;
      }
    }
  }

  output.push('</tv>');

  console.log(`Stats: ${stats.channels} channels, ${stats.programmes} programmes, ${stats.filtered} filtered`);

  return { xml: output.join('\n'), stats };
}

function parseXmltvTime(timeStr) {
  if (!timeStr) return null;
  try {
    const datePart = timeStr.substring(0, 14);
    return new Date(
      parseInt(datePart.substring(0, 4)),
      parseInt(datePart.substring(4, 6)) - 1,
      parseInt(datePart.substring(6, 8)),
      parseInt(datePart.substring(8, 10)),
      parseInt(datePart.substring(10, 12)),
      parseInt(datePart.substring(12, 14))
    );
  } catch {
    return null;
  }
}

function escapeXml(str) {
  if (!str) return '';
  return str.toString()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  if (!str) return '';
  return str.toString()
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/'/g, "'");
}

function safeEscapeXml(str) {
  if (!str) return '';
  return escapeXml(unescapeXml(str));
}

async function fetchUrl(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    redirect: 'follow'
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch playlist: HTTP ${response.status}`);
  }

  return await response.text();
}
