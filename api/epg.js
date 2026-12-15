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

    const m3uChannels = await parseM3uPlaylist(playlistUrl);
    if (m3uChannels.length === 0) {
      return res.status(400).json({
        error: 'No channels with tvg-id found in playlist (or playlist returned empty)',
        playlistUrl
      });
    }

    const epgData = await downloadAndParseJson(CONFIG.jsonEpgUrl);
    if (!epgData || !epgData.v) {
      return res.status(500).json({ error: 'Invalid EPG data format' });
    }

    const { xml: epgXml, stats, unmatchedSamples } = buildEpgFromJson(epgData, m3uChannels);
    const xmlBuffer = Buffer.from(epgXml, 'utf-8');
    const uncompressedMb = (xmlBuffer.length / 1024 / 1024).toFixed(2);

    if (req.query.debug === '1') {
      return res.status(200).json({
        stats,
        uncompressedMb,
        totalM3uWithId: m3uChannels.length,
        sampleUnmatchedM3u: unmatchedSamples,
        xmlPreview: epgXml.slice(0, 1500)
      });
    }

    if (req.query.gz !== '1' && xmlBuffer.length < 4.2 * 1024 * 1024) {
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline; filename="epg.xml"');
      return res.status(200).send(xmlBuffer);
    }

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

function normalizeCountry(code) {
  if (!code) return '';
  const c = code.toLowerCase();
  if (c === 'gb') return 'uk';
  return c;
}

function cleanNameStr(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    // Remove common IPTV prefixes like "PT: ", "UK | ", "[ES] ", "(FR) "
    .replace(/^(\[[^\]]+\]|\([^)]+\)|[a-z]{2,3}\s*[:|-])\s*/i, '')
    // Replace '&' with 'and'
    .replace(/&/g, 'and')
    // Remove quality / feed tags
    .replace(/\b(hd|sd|fhd|uhd|4k|8k|hevc|h265|h264|raw|backup|alt|vip)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

function parseChannelId(id) {
  if (!id) return { name: '', country: '' };
  const clean = id.trim().toLowerCase().split('@')[0];
  const parts = clean.split('.');

  let country = '';
  if (parts.length > 1 && /^[a-z]{2,3}$/.test(parts[parts.length - 1])) {
    country = normalizeCountry(parts.pop());
  }

  const name = cleanNameStr(parts.join(' '));
  return { name, country };
}

async function parseM3uPlaylist(url) {
  const content = await fetchUrl(url);
  const lines = content.split(/\r?\n/);
  const channels = [];
  const seenIds = new Set();

  for (const line of lines) {
    if (!line.startsWith('#EXTINF')) continue;

    const idMatch = line.match(/tvg-id="([^"]+)"/i);
    const rawId = idMatch && idMatch[1] ? idMatch[1].trim() : '';
    if (!rawId || seenIds.has(rawId)) continue;
    seenIds.add(rawId);

    const commaIdx = line.lastIndexOf(',');
    const rawDisplay = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : '';

    const parsedId = parseChannelId(rawId);
    const cleanDisplay = cleanNameStr(rawDisplay);

    channels.push({
      rawId,
      idName: parsedId.name,
      country: parsedId.country,
      displayName: cleanDisplay
    });
  }

  return channels;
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

function buildEpgFromJson(epgData, m3uChannels) {
  // Index all EPG channels by multiple keys for fast multi-tier lookup
  const byExactKey = new Map();     // "rtp1|pt" -> epgChannel
  const byDisplayKey = new Map();   // "rtp1|pt" (using channel.n) -> epgChannel
  const byNameOnly = new Map();     // "eurosport1" -> [epgChannels]

  if (epgData.c && Array.isArray(epgData.c)) {
    for (const ch of epgData.c) {
      if (!ch.i) continue;
      const { name, country } = parseChannelId(ch.i);
      const cleanDisp = cleanNameStr(ch.n);

      if (name && country) {
        const key = `${name}|${country}`;
        if (!byExactKey.has(key)) byExactKey.set(key, ch);
      }

      if (cleanDisp && country) {
        const dKey = `${cleanDisp}|${country}`;
        if (!byDisplayKey.has(dKey)) byDisplayKey.set(dKey, ch);
      }

      if (name) {
        if (!byNameOnly.has(name)) byNameOnly.set(name, []);
        byNameOnly.get(name).push(ch);
      }
    }
  }

  // Match each M3U channel to an EPG channel
  // epgIdToM3uIds: Map<epgChannelId, Set<m3uRawId>>
  const epgIdToM3uIds = new Map();
  const matchedEpgChannels = new Map(); // epgChannelId -> epgChannel object
  const unmatchedSamples = [];
  let matchBreakdown = { tier1_id: 0, tier2_display: 0, tier3_crossRegion: 0, unmatched: 0 };

  for (const m3u of m3uChannels) {
    let matched = null;

    // Tier 1: Exact normalized ID + Country
    if (m3u.idName && m3u.country) {
      matched = byExactKey.get(`${m3u.idName}|${m3u.country}`);
      if (matched) matchBreakdown.tier1_id++;
    }

    // Tier 2: Display Name + Country
    if (!matched && m3u.displayName && m3u.country) {
      matched = byDisplayKey.get(`${m3u.displayName}|${m3u.country}`) ||
                byExactKey.get(`${m3u.displayName}|${m3u.country}`);
      if (matched) matchBreakdown.tier2_display++;
    }

    // Tier 3: Name-only cross-region fallback (if unambiguous <= 2 regions)
    if (!matched && m3u.idName) {
      const candidates = byNameOnly.get(m3u.idName);
      if (candidates && candidates.length > 0 && candidates.length <= 2) {
        matched = candidates[0];
        matchBreakdown.tier3_crossRegion++;
      }
    }

    if (matched) {
      if (!epgIdToM3uIds.has(matched.i)) {
        epgIdToM3uIds.set(matched.i, new Set());
        matchedEpgChannels.set(matched.i, matched);
      }
      epgIdToM3uIds.get(matched.i).add(m3u.rawId);
    } else {
      matchBreakdown.unmatched++;
      if (unmatchedSamples.length < 25) {
        unmatchedSamples.push({ tvgId: m3u.rawId, display: m3u.displayName });
      }
    }
  }

  const output = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv generator-info-name="epgshare01-slim">'
  ];
  const seenChannels = new Set();
  const seenProgrammes = new Set();

  let stats = {
    channels: 0,
    programmes: 0,
    filtered: 0,
    matchBreakdown
  };

  for (const [epgId, m3uIdSet] of epgIdToM3uIds.entries()) {
    const channel = matchedEpgChannels.get(epgId);
    for (const m3uId of m3uIdSet) {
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

  const stringPool = epgData.sp || [];
  const poolMatchCache = new Array(stringPool.length);
  for (let i = 0; i < stringPool.length; i++) {
    const spId = stringPool[i];
    poolMatchCache[i] = epgIdToM3uIds.has(spId) ? epgIdToM3uIds.get(spId) : null;
  }

  const now = Date.now();
  const pastCutoff = CONFIG.daysPast >= 0 ? now - (CONFIG.daysPast * 24 * 60 * 60 * 1000) : null;
  const futureCutoff = CONFIG.daysFuture > 0 ? now + (CONFIG.daysFuture * 24 * 60 * 60 * 1000) : null;

  if (epgData.p && Array.isArray(epgData.p)) {
    for (const prog of epgData.p) {
      const channelIdx = prog[0];
      const matchedM3uIds = poolMatchCache[channelIdx];

      if (!matchedM3uIds) {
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

      for (const m3uId of matchedM3uIds) {
        const progKey = `${m3uId}_${startFormatted}_${stopFormatted}`;
        if (seenProgrammes.has(progKey)) continue;
        seenProgrammes.add(progKey);

        let xml = `<programme start="${startFormatted}" stop="${stopFormatted}" channel="${safeEscapeXml(m3uId)}">`;
        xml += `<title>${title}</title>`;
        if (subtitle) xml += `<sub-title>${subtitle}</sub-title>`;
        if (desc) xml += `<desc>${desc}</desc>`;
xml += </programme>;
output.push(  ${xml});
stats.programmes++;
}
}
}
output.push('');
return { xml: output.join('\n'), stats, unmatchedSamples };
}
function formatXmltvTime(timeVal) {
if (!timeVal) return null;
const str = timeVal.toString().trim();
const match = str.match(/^(\d{14})(?:\s*([+-]\d{4}))?/);
if (!match) return null;
return ${match[1]} ${match[2] || '+0000'};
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
return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]|\uD800-\uDBFF|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}
function escapeXml(str) {
if (!str) return '';
return stripInvalidXmlChars(str.toString())
.replace(/&/g, '&')
.replace(/</g, '<')
.replace(/>/g, '>')
.replace(/"/g, '"')
.replace(/'/g, ''');
}
function unescapeXml(str) {
if (!str) return '';
return str.toString()
.replace(/&/g, '&')
.replace(/</g, '<')
.replace(/>/g, '>')
.replace(/"/g, '"')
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
throw new Error(Failed to fetch playlist: HTTP ${response.status});
}
return await response.text();
}
