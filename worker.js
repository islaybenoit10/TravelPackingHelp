/**
 * Forecast Worker — TravelPackingHelp
 *
 * Takes a US city + state, hands back seven days of weather for it.
 * Runs the National Weather Service chain on Cloudflare's side, because a
 * browser cannot set the User-Agent header the NWS requires.
 *
 *   GET /?city=Spokane&state=WA
 *
 * Returns JSON:
 *   { place: "Spokane, WA", days: [ { date, name, high, low, wind, gust,
 *     rainChance, short, windy } ] }
 */

const NWS = "https://api.weather.gov";

// The NWS wants to know who is calling. Cloudflare sets its own headers, so
// this is added on top.
const NWS_HEADERS = {
  "User-Agent": "TravelPackingHelp (BMIS 235 student project)",
  "Accept": "application/geo+json",
};

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=1800",
};

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
        },
      });
    }

    const city = (url.searchParams.get("city") || "").trim();
    const state = (url.searchParams.get("state") || "").trim();

    if (!city || !state) {
      return json({ error: "Send both a city and a state, e.g. ?city=Spokane&state=WA" }, 400);
    }

    try {
      const point = await geocode(city, state);
      if (!point) {
        return json({ error: "I could not find " + city + ", " + state + ". Check the spelling and try again." }, 404);
      }

      const days = await forecastFor(point.lat, point.lon);
      if (!days.length) {
        return json({ error: "The forecast service had no data for that location." }, 502);
      }

      return json({
        place: point.label,
        days: days.slice(0, 7),
      });
    } catch (err) {
      return json({ error: "The forecast service is not responding right now. Try again shortly." }, 502);
    }
  },
};

/**
 * Turn "Spokane", "WA" into coordinates.
 *
 * The built-in table is tried FIRST. It cannot fail and it covers the towns
 * this tool is most likely to be asked about, so the common case never
 * depends on an outside service being up. The geocoders are only reached for
 * a city the table does not know.
 */
async function geocode(city, state) {
  const st = state.toUpperCase().trim().slice(0, 2);
  const clean = city.trim();

  // 1. Built-in table.
  const hit = FALLBACK[clean.toLowerCase() + "," + st.toLowerCase()];
  if (hit) return { lat: hit[0], lon: hit[1], label: titleCase(clean) + ", " + st };

  // 2. Census endpoints. The first is its place-name mode, which is built for
  //    "City, ST" rather than a street address; the second is the address
  //    parser, kept as a second chance.
  const attempts = [
    "https://geocoding.geo.census.gov/geocoder/geographies/address" +
      "?address=" + encodeURIComponent(clean + ", " + st) +
      "&benchmark=Public_AR_Current&vintage=Current_Current&format=json",
    "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress" +
      "?address=" + encodeURIComponent(clean + ", " + st) +
      "&benchmark=Public_AR_Current&format=json",
  ];

  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt);
      if (!res.ok) continue;
      const data = JSON.parse(await res.text());
      const matches = (data && data.result && data.result.addressMatches) || [];
      if (!matches.length) continue;
      const m = matches[0];
      const found = (m.addressComponents && m.addressComponents.city) || clean;
      return {
        lat: round4(m.coordinates.y),
        lon: round4(m.coordinates.x),
        label: titleCase(found) + ", " + st,
      };
    } catch (_) {
      // try the next attempt
    }
  }

  return null;
}

function titleCase(s) {
  return String(s)
    .toLowerCase()
    .replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
}

/**
 * Coordinates -> NWS grid -> seven-day forecast, trimmed to what the page needs.
 */
async function forecastFor(lat, lon) {
  const pointsRes = await fetch(NWS + "/points/" + lat + "," + lon, { headers: NWS_HEADERS });
  if (!pointsRes.ok) throw new Error("points lookup failed");

  const points = await pointsRes.json();
  const forecastUrl = points && points.properties && points.properties.forecast;
  if (!forecastUrl) throw new Error("no forecast url on the points response");

  const forecastRes = await fetch(forecastUrl, { headers: NWS_HEADERS });
  if (!forecastRes.ok) throw new Error("forecast lookup failed");

  const forecast = await forecastRes.json();
  const periods = (forecast && forecast.properties && forecast.properties.periods) || [];

  return periods.map(function (p) {
    const wind = parseWind(p.windSpeed);
    const pop = p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value;
    return {
      date: (p.startTime || "").slice(0, 10),
      name: p.name,
      isDaytime: !!p.isDaytime,
      high: p.isDaytime ? p.temperature : null,
      low: !p.isDaytime ? p.temperature : null,
      wind: wind.mid,
      gust: wind.max,
      rainChance: pop === null || pop === undefined ? 0 : pop,
      short: p.shortForecast || "",
      windy: wind.max >= 20,
    };
  });
}

/** "8 mph" -> {mid:8,max:8};  "10 to 15 mph" -> {mid:13,max:15} */
function parseWind(text) {
  const nums = String(text || "").match(/\d+/g);
  if (!nums || !nums.length) return { mid: 0, max: 0 };
  const vals = nums.map(Number);
  const max = Math.max.apply(null, vals);
  let sum = 0;
  for (const v of vals) sum += v;
  return { mid: Math.round(sum / vals.length), max: max };
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: JSON_HEADERS,
  });
}

/**
 * Towns this project is most likely to be used for. Checked before any
 * outside service, so these always resolve.
 */
const FALLBACK = {
  "spokane,wa": [47.6588, -117.426],
  "pullman,wa": [46.7298, -117.1817],
  "seattle,wa": [47.6062, -122.3321],
  "walla walla,wa": [46.0646, -118.343],
  "portland,or": [45.5152, -122.6784],
  "bend,or": [44.0582, -121.3153],
  "bandon,or": [43.1189, -124.4084],
  "eugene,or": [44.0521, -123.0868],
  "boise,id": [43.615, -116.2023],
  "coeur d'alene,id": [47.6777, -116.7805],
  "missoula,mt": [46.8721, -113.994],
  "denver,co": [39.7392, -104.9903],
  "boulder,co": [40.015, -105.2705],
  "salt lake city,ut": [40.7608, -111.891],
  "tempe,az": [33.4255, -111.94],
  "tucson,az": [32.2226, -110.9747],
  "scottsdale,az": [33.4942, -111.9261],
  "phoenix,az": [33.4484, -112.074],
  "las vegas,nv": [36.1699, -115.1398],
  "palm springs,ca": [33.8303, -116.5453],
  "san diego,ca": [32.7157, -117.1611],
  "los angeles,ca": [34.0522, -118.2437],
  "monterey,ca": [36.6002, -121.8947],
  "san francisco,ca": [37.7749, -122.4194],
  "sacramento,ca": [38.5816, -121.4944],
  "dallas,tx": [32.7767, -96.797],
  "austin,tx": [30.2672, -97.7431],
  "houston,tx": [29.7604, -95.3698],
  "el paso,tx": [31.7619, -106.485],
  "orlando,fl": [28.5383, -81.3792],
  "miami,fl": [25.7617, -80.1918],
  "atlanta,ga": [33.749, -84.388],
  "savannah,ga": [32.0809, -81.0912],
  "nashville,tn": [36.1627, -86.7816],
  "charlotte,nc": [35.2271, -80.8431],
  "charleston,sc": [32.7765, -79.9311],
  "myrtle beach,sc": [33.6891, -78.8867],
  "chicago,il": [41.8781, -87.6298],
  "kansas city,mo": [39.0997, -94.5786],
  "st. louis,mo": [38.627, -90.1994],
  "minneapolis,mn": [44.9778, -93.265],
  "omaha,ne": [41.2565, -95.9345],
  "tulsa,ok": [36.154, -95.9928],
  "albuquerque,nm": [35.0844, -106.6504],
  "honolulu,hi": [21.3069, -157.8583],
  "boston,ma": [42.3601, -71.0589],
  "new york,ny": [40.7128, -74.006],
  "washington,dc": [38.9072, -77.0369],
};
