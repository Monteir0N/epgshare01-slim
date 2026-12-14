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
  daysPast: 0,
  daysFuture: 1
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

    const m3uIdMap = await extractTvgIds(playlistUrl);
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
    const xmlBuffer = Buffer.from(epgXml, 'utf-8');
    const uncompressedMb = (xmlBuffer.length / 1024 / 1024).toFixed(2);

    if (req.query.debug === '1') {
      return res.status(200).json({
        stats,
        uncompressedMb,
        sampleRawStart: epgData.p && epgData.p[0] ? epgData.p[0][1] : null,
        xmlPreview: epgXml.slice(0, 1500)
      });
    }

    // Serve plain XML if under Vercel's 4.2 MB safe limit (unless &gz=1 is requested)
    if (req.query.gz !== '1' && xmlBuffer.length < 4.2 * 1024 * 1024) {
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline; filename="epg.xml"');
      return res.status(200).send(xmlBuffer);
    }

    // Fallback to Gzip if larger than 4.2 MB or &gz=1 is passed
    const compressed = zlib.gzipSync(xmlBuffer);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', 'attachment; filename="epg.xml.gz"');
    res.setHeader('Content-Length', compressed.length);
    return res.status(200).send(compressed);

  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: error.message });
  }
};

function normalizeChannelKey(id) {
  if (!id) return '';
  let clean = id.trim().toLowerCase().split('@')[0];
  const parts = clean.split('.');
  
  let country = '';
  if (parts.length > 1 && /^[a-z]{2,3}$/.test(parts[parts.length - 1])) {
    country = parts.pop();
  }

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

  return JSON.parse(jsonBuffer.toString('utf-8'));
}

function buildEpgFromJson(epgData, m3uIdMap) {
  const output = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv generator-info-name="epgshare01-slim">'
  ];
  const seenChannels = new Set();
  const seenProgrammes = new Set();

  let stats = { channels: 0, programmes: 0, filtered: 0 };
  const stringPool = epgData.sp || [];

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

      for (const m3uId of matchedM3uIds) {
        if (seenChannels.has(m3uId)) continue;
        seenChannels.add(m3uId);

        const displayName = safeEscapeXml(channel.n || m3uId);
        let xml = `<channel id="${safeEscapeXml(m3uId)}">`;
        xml += `<display-name>${displayName}</display-name>`;
        if (channel.ic) xml += `<icon src="${safeEscapeXml(channel.ic)}"/>`;
        xml += `</channel>`;

        output.push(`  ${xml}`);
        stats.channels++;
      }
    }
  }

  const now = Date.now();
  const pastCutoff = CONFIG.daysPast >= 0 ? now - (CONFIG.daysPast * 24 * 60 * 60 * 1000) : null;
  const futureCutoff = CONFIG.daysFuture > 0 ? now + (CONFIG.daysFuture * 24 * 60 * 60 * 1000) : null;

  if (epgData.p && Array.isArray(epgData.p)) {
    for (const prog of epgData.p) {
      const channelIdx = prog[0];
      const matchedKey = poolKeyCache[channelIdx];

      if (!matchedKey) {
        stats.filtered++;
        continue;
      }

      const startFormatted = formatXmltvTime(prog[1]);
      const stopFormatted = formatXmltvTime(prog[2]);

      if (!startFormatted || !stopFormatted) {
        stats.filtered++;
        continue;
      }

      if (pastCutoff !== null) {
        const stopDate = parseXmltvTime(stopFormatted);
        if (stopDate && stopDate.getTime() < pastCutoff) {
          stats.filtered++;
          continue;
        }
      }

      if (futureCutoff !== null) {
        const startDate = parseXmltvTime(startFormatted);
        if (startDate && startDate.getTime() > futureCutoff) {
          stats.filtered++;
          continue;
        }
      }

      const title = safeEscapeXml(prog[3] || 'No Title');
      const subtitle = prog[4] ? safeEscapeXml(prog[4]) : null;
      const desc = prog[5] ? safeEscapeXml(prog[5]) : null;
      const matchedM3uIds = m3uIdMap.get(matchedKey);

      for (const m3uId of matchedM3uIds) {
        const progKey = `${m3uId}_${startFormatted}_${stopFormatted}`;
        if (seenProgrammes.has(progKey)) continue;
        seenProgrammes.add(progKey);

        let xml = `<programme start="${startFormatted}" stop="${stopFormatted}" channel="${safeEscapeXml(m3uId)}">`;
        xml += `<title>${title}</title>`;
        if (subtitle) xml += `<sub-title>${subtitle}</sub-title>`;
        if (desc) xml += `<desc>${desc}</desc>`;
        xml += `</programme>`;

        output.push(`  ${xml}`);
        stats.programmes++;
      }
    }
  }

  output.push('</tv>');

  return { xml: output.join('\n'), stats };
}

// Guarantees strict "YYYYMMDDHHMMSS +0000" format without duplicate offsets
function formatXmltvTime(timeVal) {
  if (!timeVal) return null;
  const str = timeVal.toString().trim();
  const match = str.match(/^(\d{14})(?:\s*([+-]\d{4}))?/);
  if (!match) return null;
  return `${match[1]} ${match[2] || '+0000'}`;
}

function parseXmltvTime(timeStr) {
  if (!timeStr) return null;
  try {
    const datePart = timeStr.substring(0, 14);
    return new Date(
      Date.UTC(
        parseInt(datePart.substring(0, 4)),
        parseInt(datePart.substring(4, 6)) - 1,
        parseInt(datePart.substring(6, 8)),
        parseInt(datePart.substring(8, 10)),
        parseInt(datePart.substring(10, 12)),
        parseInt(datePart.substring(12, 14))
      )
    );
  } catch {
    return null;
  }
}

function stripInvalidXmlChars(str) {
  // Remove illegal XML 1.0 control chars and lone UTF-16 surrogates
  return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function escapeXml(str) {
  if (!str) return '';
  return stripInvalidXmlChars(str.toString())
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
    .replace(/&apos;/g, "'");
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
