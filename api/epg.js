const zlib = require('zlib');

const CONFIG = {
  // Built twice daily by .github/workflows/update-epg.yml and published to the "data" branch:
  //   epg-index.json.gz       channel list + string pool (small, always loaded)
  //   shards/<key>.json.gz    programmes, one file per country suffix (loaded on demand)
  dataBaseUrl: [
    'https://github.com',
    'Monteir0N',
    'epgshare01-slim',
    'raw',
    'refs',
    'heads',
    'data'
  ].join('/'),
  shardConcurrency: 3,
  daysPast: 0,
  daysFuture: 1
};

// MUST stay identical to shard_key() in epgshare01-to-json.py.
function shardKey(channelId) {
  if (!channelId.includes('.')) return 'misc';
  const suffix = channelId
    .slice(channelId.lastIndexOf('.') + 1)
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 40);
  return suffix || 'misc';
}

// Downloads only the shards that contain the matched channels and hands each one to
// onShard(programmes) as soon as it arrives. Shards are processed one at a time and then
// dropped, so memory stays at "one shard" instead of "every matched shard" - this matters
// for very large playlists that match channels from many countries.
async function forEachShard(epgIds, onShard) {
  const keys = [...new Set(epgIds.map(shardKey))];
  let next = 0;

  async function worker() {
    while (next < keys.length) {
      const key = keys[next++];
      const shard = await downloadAndParseJson(`${CONFIG.dataBaseUrl}/shards/${key}.json.gz`, { optional: true });
      if (shard && Array.isArray(shard.p)) onShard(shard.p);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONFIG.shardConcurrency, keys.length) }, worker));
}

// Common IPTV prefix aliases -> ISO country code
const PREFIX_ALIASES = {
  af: 'za', // Africa / Sub-Saharan feeds often map to ZA or specific country suffix in title
  ar: 'ae',
  uk: 'uk',
  gb: 'uk',
  en: 'uk',
  pt: 'pt',
  es: 'es',
  fr: 'fr',
  de: 'de',
  it: 'it',
  nl: 'nl',
  be: 'be',
  br: 'br',
  us: 'us',
  ca: 'ca',
  tr: 'tr',
  pl: 'pl',
  ro: 'ro',
  gr: 'gr',
  in: 'in',
  au: 'au',
  nz: 'nz',
  za: 'za',
  ng: 'ng',
  ke: 'ke',
  gh: 'gh',
  et: 'et',
  sn: 'sn',
  ml: 'ml',
  bj: 'bj',
  rw: 'rw'
};

// Country name in title -> ISO code (e.g. "Touba Vision -Senegal" -> sn)
const COUNTRY_WORDS = {
  senegal: 'sn',
  mali: 'ml',
  ethiopia: 'et',
  benin: 'bj',
  rwanda: 'rw',
  ghana: 'gh',
  nigeria: 'ng',
  kenya: 'ke',
  uganda: 'ug',
  tanzania: 'tz',
  southafrica: 'za',
  portugal: 'pt',
  spain: 'es',
  france: 'fr',
  germany: 'de',
  italy: 'it',
  brazil: 'br',
  brasil: 'br',
  canada: 'ca',
  australia: 'au',
  india: 'in',
  turkey: 'tr',
  qatar: 'qa',
  uae: 'ae',
  saudi: 'sa',
  egypt: 'eg'
};

const REGION_GROUPS = {
  qa: 'mena', ae: 'mena', sa: 'mena', eg: 'mena', kw: 'mena', bh: 'mena', om: 'mena', jo: 'mena', lb: 'mena', iq: 'mena',
  uk: 'uk_ie', gb: 'uk_ie', ie: 'uk_ie',
  us: 'na', ca: 'na',
  de: 'dach', at: 'dach', ch: 'dach',
  pt: 'iberia', es: 'iberia',
  se: 'nordic', no: 'nordic', dk: 'nordic', fi: 'nordic',
  nl: 'benelux', be: 'benelux', lu: 'benelux'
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

    const { channels: m3uChannels, playlistStats } = await parseM3uPlaylist(playlistUrl);
    if (m3uChannels.length === 0) {
      return res.status(400).json({
        error: 'No channels found in playlist (or playlist returned empty)',
        playlistUrl,
        playlistStats
      });
    }

    const epgData = await downloadAndParseJson(`${CONFIG.dataBaseUrl}/epg-index.json.gz`);
    if (!epgData || !epgData.v) {
      return res.status(500).json({ error: 'Invalid EPG data format' });
    }

    const { xml: epgXml, stats, unmatchedSamples, epgIdToM3uIds } = await buildEpgFromJson(epgData, m3uChannels, playlistStats, forEachShard);

    const xmlBuffer = Buffer.from(epgXml, 'utf-8');
    const uncompressedMb = (xmlBuffer.length / 1024 / 1024).toFixed(2);

     if (req.query.debug === '1') {
      const f = (req.query.filter || 'pt:').toLowerCase();
      const matchedPt = [];
      for (const [epgId, m3uSet] of epgIdToM3uIds.entries()) {
        for (const m3uId of m3uSet) {
          if (m3uId.toLowerCase().includes(f)) {
            matchedPt.push({ m3uId, matchedEpgId: epgId });
          }
        }
      }

      const unmatchedPt = unmatchedSamples
        .filter(u => u.rawDisplay.toLowerCase().includes(f) || u.tvgId.toLowerCase().includes(f))
        .slice(0, 40);

      return res.status(200).json({
        stats,
        uncompressedMb,
        matchedForFilter: matchedPt.slice(0, 40),
        unmatchedForFilter: unmatchedPt
      });
    }


    // Serve plain XML if under Vercel's 4.2 MB safe limit (unless &gz=1 is passed)
    if (req.query.gz !== '1' && xmlBuffer.length < 4.2 * 1024 * 1024) {
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline; filename="epg.xml"');
      return res.status(200).send(xmlBuffer);
    }

    // Gzipped XML for large playlists (supported natively by IPTVnator)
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
  return PREFIX_ALIASES[c] || c;
}

function getRegionGroup(country) {
  if (!country) return '';
  return REGION_GROUPS[country] || country;
}

function extractTrailingCountry(rawDisplay) {
  const parenCode = rawDisplay.match(/[\(\[]([a-z]{2})[\)\]]\s*$/i);
  if (parenCode) {
    const code = parenCode.at(1).toLowerCase();
    if (!['hd', 'sd', '4k', '8k', 'tv'].includes(code)) return normalizeCountry(code);
  }
  if (!rawDisplay) return '';
  // Matches "-Senegal", "- Mali", "(Ethiopia)", "[Brazil]" at the end
  const m = rawDisplay.match(/(?:-|\[|\()\s*([a-zA-Z\s]{3,20})(?:\]|\))?\s*$/);
  if (!m) return '';
  const word = m[1].toLowerCase().replace(/[^a-z]/g, '');
  return COUNTRY_WORDS[word] || '';
}

function cleanNameStr(str) {
  if (!str) return '';
    let s = str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/^(\[[^\]]+\]|\([^)]+\)|[a-z]{2,4}\s*[:|-])\s*/i, '');
  s = s.replace(/\s*[\(\[]\d+[\)\]]\s*$/g, '');
  s = s.replace(/\s*[\(\[][a-z]{2}[\)\]]\s*$/gi, '');
  s = s.replace(/\s*(?:-|\[|\()\s*(senegal|mali|ethiopia|benin|rwanda|ghana|nigeria|kenya|uganda|tanzania|south\s*africa|portugal|spain|france|germany|italy|brazil|brasil|canada|australia|india|turkey|qatar|uae|saudi|egypt)\s*(?:\]|\))?\s*$/i, '');

  return s
    .replace(/&/g, 'and')
    .replace(/\b(hd|sd|fhd|uhd|4k|8k|hevc|h265|h264|raw|backup|alt|vip|tv|channel|global)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

function detectCountryFromPrefix(rawDisplay) {
  if (!rawDisplay) return '';
  const m = rawDisplay.match(/^(?:\[|\()?([a-z]{2,3})(?:\]|\)|\s*[:|-])/i);
  if (!m) return '';
  const code = m[1].toLowerCase();
  const ignore = new Set(['vip', 'fhd', 'uhd', 'raw', 'alt', 'new', 'hot', 'top', 'ppv', 'vod', 'liv']);
  if (ignore.has(code)) return '';
  return normalizeCountry(code);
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
  const seenKeys = new Set();

  const playlistStats = {
    totalExtinfLines: 0,
    withTvgId: 0,
    withoutOrEmptyTvgId: 0,
    uniqueChannelsQueued: 0
  };

  for (const line of lines) {
    if (!line.startsWith('#EXTINF')) continue;
    playlistStats.totalExtinfLines++;

    const idMatch = line.match(/tvg-id="([^"]*)"/i);
    const rawId = idMatch && idMatch[1] ? idMatch[1].trim() : '';

    const commaIdx = line.lastIndexOf(',');
    const rawDisplay = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : '';
    const cleanDisplay = cleanNameStr(rawDisplay);

    if (rawId) {
      playlistStats.withTvgId++;
    } else {
      playlistStats.withoutOrEmptyTvgId++;
    }

    // Use rawId if present, otherwise use rawDisplay so IPTVnator matches the channel title
    const nameMatch = line.match(/tvg-name="([^"]*)"/i);
    const tvgName = nameMatch && nameMatch.at(1) ? nameMatch.at(1).trim() : '';
    const effectiveId = rawId || tvgName || rawDisplay;
    
    if (!effectiveId) continue;

    const dedupeKey = `${rawId.toLowerCase()}|${cleanDisplay}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const parsedId = rawId ? parseChannelId(rawId) : { name: '', country: '' };
    const trailingCountry = extractTrailingCountry(rawDisplay);
    const prefixCountry = detectCountryFromPrefix(rawDisplay);
    const country = parsedId.country || trailingCountry || prefixCountry;

    channels.push({
      rawId: effectiveId,
      hasExplicitId: Boolean(rawId),
      idName: parsedId.name,
      country,
      region: getRegionGroup(country),
      displayName: cleanDisplay,
      rawDisplay
    });
  }

  playlistStats.uniqueChannelsQueued = channels.length;
  return { channels, playlistStats };
}

async function downloadAndParseJson(url, { optional = false } = {}) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    redirect: 'follow'
  });

  // A missing shard just means "no programmes for that country"; a missing index is an error.
  if (optional && response.status === 404) return null;

  if (!response.ok) {
    throw new Error(`Failed to download EPG: HTTP ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const isGzipped = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  const jsonBuffer = isGzipped ? zlib.gunzipSync(buffer) : buffer;

  return JSON.parse(jsonBuffer.toString('utf-8'));
}

async function buildEpgFromJson(epgData, m3uChannels, playlistStats, forEachShard) {
  const byExactKey = new Map();
  const byDisplayKey = new Map();
  const byRegionKey = new Map();
  const byNameOnly = new Map();

  if (epgData.c && Array.isArray(epgData.c)) {
    for (const ch of epgData.c) {
      if (!ch.i) continue;
      const { name, country } = parseChannelId(ch.i);
      const cleanDisp = cleanNameStr(ch.n);
      const region = getRegionGroup(country);

      if (name && country) {
        const key = `${name}|${country}`;
        if (!byExactKey.has(key)) byExactKey.set(key, ch);
      }

      if (cleanDisp && country) {
        const dKey = `${cleanDisp}|${country}`;
        if (!byDisplayKey.has(dKey)) byDisplayKey.set(dKey, ch);
      }

      if (name && region) {
        const rKey = `${name}|${region}`;
        if (!byRegionKey.has(rKey)) byRegionKey.set(rKey, ch);
      }

      if (cleanDisp && region) {
        const drKey = `${cleanDisp}|${region}`;
        if (!byRegionKey.has(drKey)) byRegionKey.set(drKey, ch);
      }

      if (name) {
        if (!byNameOnly.has(name)) byNameOnly.set(name, []);
        byNameOnly.get(name).push(ch);
      }
      if (cleanDisp && cleanDisp !== name) {
        if (!byNameOnly.has(cleanDisp)) byNameOnly.set(cleanDisp, []);
        byNameOnly.get(cleanDisp).push(ch);
      }
    }
  }

  const epgIdToM3uIds = new Map();
  const matchedEpgChannels = new Map();
  const unmatchedSamples = [];
  let matchBreakdown = {
    tier1_exactId: 0,
    tier2_displayCountry: 0,
    tier3_regionalGroup: 0,
    tier4_globalName: 0,
    unmatched: 0
  };

  for (const m3u of m3uChannels) {
    let matched = null;

    // Tier 1: Exact normalized ID + Country (e.g., "DAZN1.pt" -> "dazn1|pt")
    if (m3u.idName && m3u.country) {
      matched = byExactKey.get(`${m3u.idName}|${m3u.country}`);
      if (matched) matchBreakdown.tier1_exactId++;
    }

    // Tier 2: Display Name + Country (e.g., "PT: dazn 1" -> "dazn1|pt")
    if (!matched && m3u.displayName && m3u.country) {
      matched = byDisplayKey.get(`${m3u.displayName}|${m3u.country}`) ||
                byExactKey.get(`${m3u.displayName}|${m3u.country}`);
      if (matched) matchBreakdown.tier2_displayCountry++;
    }

    // Tier 3: Regional Group match
    if (!matched && m3u.region) {
      if (m3u.idName) {
        matched = byRegionKey.get(`${m3u.idName}|${m3u.region}`);
      }
      if (!matched && m3u.displayName) {
        matched = byRegionKey.get(`${m3u.displayName}|${m3u.region}`);
      }
      if (matched) matchBreakdown.tier3_regionalGroup++;
    }

    // Tier 4: Global Name-only fallback (when unambiguous)
    if (!matched && !m3u.country) {
      const candidates = (m3u.idName && byNameOnly.get(m3u.idName)) ||
                         (m3u.displayName && byNameOnly.get(m3u.displayName));
      if (candidates && candidates.length > 0 && candidates.length <= 15) {
        matched = candidates[0];
        matchBreakdown.tier4_globalName++;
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
      if (unmatchedSamples.length < 1000) {
        unmatchedSamples.push({
          tvgId: m3u.hasExplicitId ? m3u.rawId : '(empty)',
          rawDisplay: m3u.rawDisplay,
          parsedKey: `${m3u.displayName || m3u.idName}|${m3u.country}`
        });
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
    playlistStats,
    epgJsonTotalChannels: epgData.c ? epgData.c.length : 0,
    matchedChannels: 0,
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
      stats.matchedChannels++;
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

  // Called once per downloaded shard; only matched channels' programmes are turned into XML.
  const processProgrammes = (programmes) => {
    const lines = [];
    for (const prog of programmes) {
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
        xml += `</programme>`;

        lines.push(`  ${xml}`);
        stats.programmes++;
      }
    }
    if (lines.length) output.push(lines.join('\n'));
  };

  // Only now that we know which channels matched do we download their programmes.
  await forEachShard([...epgIdToM3uIds.keys()], processProgrammes);

  output.push('</tv>');

  return { xml: output.join('\n'), stats, unmatchedSamples, epgIdToM3uIds };
}

function formatXmltvTime(timeVal) {
  if (!timeVal) return null;
  const str = timeVal.toString().trim();
  const match = str.match(/^(\d{14})(?:\s*([+-]\d{4}))?/);
  if (!match) return null;
  const offset = match[2] || '+0000';
  return `${match[1]} ${offset}`;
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

function escapeXml(str) {
  if (!str) return '';
  return str
    .toString()
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  if (!str) return '';
  return str
    .toString()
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
