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

    const tvgIds = await extractTvgIds(playlistUrl);
    console.log(`Found ${tvgIds.size} tvg-ids`);

    if (tvgIds.size === 0) {
      return res.status(400).json({
        error: 'No tvg-id attributes found in playlist (or playlist returned empty)',
        playlistUrl
      });
    }

    const epgData = await downloadAndParseJson(CONFIG.jsonEpgUrl);

    if (!epgData || !epgData.v) {
      return res.status(500).json({ error: 'Invalid EPG data format' });
    }

    console.log(`EPG format version: ${epgData.v}`);
    console.log(`String pool size: ${epgData.sp ? epgData.sp.length : 0}`);
    console.log(`Channels: ${epgData.c ? epgData.c.length : 0}`);
    console.log(`Programmes: ${epgData.p ? epgData.p.length : 0}`);

    const { xml: epgXml, stats } = buildEpgFromJson(epgData, tvgIds);
    console.log('Built filtered EPG');

    // Visit ?playlist=YOUR_URL&debug=1 in your browser to inspect IDs and stats
    if (req.query.debug === '1') {
      return res.status(200).json({
        stats,
        m3uTvgIdsCount: tvgIds.size,
        sampleM3uIds: Array.from(tvgIds).slice(0, 15),
        sampleEpgJsonIds: (epgData.c || []).slice(0, 15).map(c => c.i),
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

async function extractTvgIds(url) {
  const content = await fetchUrl(url);
  const tvgIds = new Set();
  const regex = /tvg-id="([^"]+)"/gi;
  let match;

  while ((match = regex.exec(content)) !== null) {
    if (match[1]) tvgIds.add(match[1].trim().toLowerCase());
  }

  return tvgIds;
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

function buildEpgFromJson(epgData, tvgIds) {
  const output = ['<?xml version="1.0" encoding="utf-8"?>', '<tv>'];
  const seenChannels = new Set();
  const seenProgrammes = new Set();

  let stats = { channels: 0, programmes: 0, filtered: 0 };

  const stringPool = epgData.sp || [];

  if (epgData.c && Array.isArray(epgData.c)) {
    for (const channel of epgData.c) {
      const channelId = channel.i;
      if (!channelId) continue;

      const normalizedId = channelId.trim().toLowerCase();
      if (!tvgIds.has(normalizedId)) continue;
      if (seenChannels.has(normalizedId)) continue;
      seenChannels.add(normalizedId);

      let xml = `<channel id="${safeEscapeXml(channelId)}">`;
      if (channel.n) xml += `<display-name>${safeEscapeXml(channel.n)}</display-name>`;
      if (channel.ic) xml += `<icon src="${safeEscapeXml(channel.ic)}" />`;
      xml += `</channel>`;

      output.push(`  ${xml}`);
      stats.channels++;
    }
  }

  console.log(`Added ${stats.channels} channels, now processing programmes...`);

  const now = Date.now();
  const pastCutoff = now - (CONFIG.daysPast * 24 * 60 * 60 * 1000);

  if (epgData.p && Array.isArray(epgData.p)) {
    let processedCount = 0;

    for (const prog of epgData.p) {
      processedCount++;

      if (processedCount % 50000 === 0) {
        console.log(`  Processed ${processedCount} programmes, added ${stats.programmes}...`);
      }

      const channelIdx = prog[0];
      const start = prog[1];
      const stop = prog[2];
      const title = prog[3];
      const subtitle = prog[4] || null;
      const desc = prog[5] || null;

      const channelId = stringPool[channelIdx];
      if (!channelId || !tvgIds.has(channelId.trim().toLowerCase())) {
        stats.filtered++;
        continue;
      }

      if (CONFIG.daysPast > 0 && stop) {
        const stopDate = parseXmltvTime(stop);
        if (stopDate && stopDate.getTime() < pastCutoff) {
          stats.filtered++;
          continue;
        }
      }

      const progKey = `${channelId.toLowerCase()}_${start}_${stop}`;
      if (seenProgrammes.has(progKey)) continue;
      seenProgrammes.add(progKey);

      let xml = `<programme channel="${safeEscapeXml(channelId)}" start="${start} +0000" stop="${stop} +0000">`;
      if (title) xml += `<title>${safeEscapeXml(title)}</title>`;
      if (subtitle) xml += `<sub-title>${safeEscapeXml(subtitle)}</sub-title>`;
      if (desc) xml += `<desc>${safeEscapeXml(desc)}</desc>`;
      xml += `</programme>`;

      output.push(`  ${xml}`);
      stats.programmes++;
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
