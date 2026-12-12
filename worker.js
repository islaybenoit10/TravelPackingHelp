/**
 * TravelPackingHelp forecast worker.
 *
 * One job, and only one: hand the website a seven-day forecast for any US
 * city or town.
 *
 * Two ways to call it:
 *   /?city=Pensacola&state=FL          the worker looks the city up
 *   /?lat=30.4213&lon=-87.2169&city=Pensacola&state=FL
 *                                      the page already found the coordinates
 *
 * Returns JSON:
 *   { place, days: [ { date, high, low, wind, gust, rainChance, short } ] }
 *
 * The lat/lon route is the more reliable one: it makes no outbound city
 * lookup, so it cannot be affected by anything blocking that lookup.
 *
 * This worker serves NO website. The site is served by the Pages project.
 */

const NWS = "https://api.weather.gov";

// No User-Agent here on purpose - Cloudflare blocks a Worker's outbound
// request when the Worker sets one.
const NWS_HEADERS = {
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
          "access-control-allow-headers": "*",
        },
      });
    }

    const city = (url.searchParams.get("city") || "").trim();
    const state = (url.searchParams.get("state") || "").trim();
    const latQ = url.searchParams.get("lat");
    const lonQ = url.searchParams.get("lon");

    // The page may geocode the city itself and hand coordinates here. That
    // path does no outbound city lookup at all.
    if (latQ && lonQ && !isNaN(Number(latQ)) && !isNaN(Number(lonQ))) {
      try {
        const days = await forecastFor(round4(Number(latQ)), round4(Number(lonQ)));
        if (!days.length) {
          return json({ error: "The forecast service had no data for that location." }, 502);
        }
        const name = city
          ? titleCase(city) + (state ? ", " + state.toUpperCase() : "")
          : "that location";
        return json({ place: name, days: days.slice(0, 7) });
      } catch (e) {
        return json({ error: "The forecast service is not responding right now. Try again shortly." }, 502);
      }
    }

    if (!city || !state) {
      return json({ error: "Send a city and state, or lat and lon, e.g. ?city=Phoenix&state=AZ" }, 400);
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

      return json({ place: point.label, days: days.slice(0, 7) });
    } catch (err) {
      return json({ error: "The forecast service is not responding right now. Try again shortly." }, 502);
    }
  },
};

/**
 * Turn "Pensacola", "FL" into coordinates.
 *
 *   1. the built-in table - instant, no network
 *   2. Nominatim (OpenStreetMap) - built for place names, covers the US
 *   3. the Census geocoder - a third chance
 */
async function geocode(city, state) {
  const st = state.toUpperCase().trim().slice(0, 2);
  const clean = city.trim();

  const hit = FALLBACK[clean.toLowerCase() + "," + st.toLowerCase()];
  if (hit) return { lat: hit[0], lon: hit[1], label: titleCase(clean) + ", " + st };

  try {
    const nomUrl = "https://nominatim.openstreetmap.org/search"
      + "?city=" + encodeURIComponent(clean)
      + "&state=" + encodeURIComponent(st)
      + "&country=United+States&format=json&limit=1";
    const res = await fetch(nomUrl);
    if (res.ok) {
      const arr = JSON.parse(await res.text());
      if (arr && arr.length) {
        return {
          lat: round4(arr[0].lat),
          lon: round4(arr[0].lon),
          label: titleCase(clean) + ", " + st,
        };
      }
    }
  } catch (_) {
    // try the next one
  }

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
      // nothing left
    }
  }

  return null;
}

function titleCase(s) {
  return String(s)
    .toLowerCase()
    .replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
}

/** Coordinates -> NWS grid -> seven-day forecast, trimmed for the page. */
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
 * The instant path. Any US city or town still works - a place that is not
 * listed here goes to the geocoders above.
 */
const FALLBACK = {
  "spokane,wa": [47.6588, -117.426],
  "pullman,wa": [46.7298, -117.1817],
  "seattle,wa": [47.6062, -122.3321],
  "walla walla,wa": [46.0646, -118.343],
  "tacoma,wa": [47.2529, -122.4443],
  "vancouver,wa": [45.6387, -122.6615],
  "yakima,wa": [46.6021, -120.5059],
  "wenatchee,wa": [47.4235, -120.3103],
  "clarkston,wa": [46.4163, -117.0452],
  "portland,or": [45.5152, -122.6784],
  "bend,or": [44.0582, -121.3153],
  "bandon,or": [43.1189, -124.4084],
  "eugene,or": [44.0521, -123.0868],
  "corvallis,or": [44.5646, -123.262],
  "boise,id": [43.615, -116.2023],
  "coeur d'alene,id": [47.6777, -116.7805],
  "moscow,id": [46.7324, -117.0002],
  "rexburg,id": [43.826, -111.7897],
  "pocatello,id": [42.8713, -112.4455],
  "missoula,mt": [46.8721, -113.994],
  "bozeman,mt": [45.677, -111.0429],
  "kalispell,mt": [48.1919, -114.3154],
  "billings,mt": [45.7833, -108.5007],
  "denver,co": [39.7392, -104.9903],
  "boulder,co": [40.015, -105.2705],
  "fort collins,co": [40.5853, -105.0844],
  "colorado springs,co": [38.8339, -104.8214],
  "salt lake city,ut": [40.7608, -111.891],
  "provo,ut": [40.2338, -111.6585],
  "logan,ut": [41.737, -111.8338],
  "st. george,ut": [37.0965, -113.5684],
  "laramie,wy": [41.3114, -105.5911],
  "jackson,wy": [43.4799, -110.7624],
  "phoenix,az": [33.4484, -112.074],
  "tempe,az": [33.4255, -111.94],
  "tucson,az": [32.2226, -110.9747],
  "scottsdale,az": [33.4942, -111.9261],
  "glendale,az": [33.5387, -112.186],
  "mesa,az": [33.4152, -111.8315],
  "flagstaff,az": [35.1983, -111.6513],
  "sedona,az": [34.8697, -111.761],
  "yuma,az": [32.6927, -114.6277],
  "las vegas,nv": [36.1699, -115.1398],
  "henderson,nv": [36.0395, -114.9817],
  "reno,nv": [39.5296, -119.8138],
  "palm springs,ca": [33.8303, -116.5453],
  "san diego,ca": [32.7157, -117.1611],
  "la jolla,ca": [32.8328, -117.2713],
  "los angeles,ca": [34.0522, -118.2437],
  "long beach,ca": [33.7701, -118.1937],
  "irvine,ca": [33.6846, -117.8265],
  "monterey,ca": [36.6002, -121.8947],
  "carmel,ca": [36.5552, -121.9233],
  "pebble beach,ca": [36.5686, -121.9499],
  "san francisco,ca": [37.7749, -122.4194],
  "palo alto,ca": [37.4419, -122.143],
  "berkeley,ca": [37.8715, -122.273],
  "sacramento,ca": [38.5816, -121.4944],
  "south lake tahoe,ca": [38.9399, -119.9772],
  "dallas,tx": [32.7767, -96.797],
  "fort worth,tx": [32.7555, -97.3308],
  "austin,tx": [30.2672, -97.7431],
  "san antonio,tx": [29.4241, -98.4936],
  "houston,tx": [29.7604, -95.3698],
  "el paso,tx": [31.7619, -106.485],
  "lubbock,tx": [33.5779, -101.8552],
  "college station,tx": [30.628, -96.3344],
  "waco,tx": [31.5493, -97.1467],
  "corpus christi,tx": [27.8006, -97.3964],
  "midland,tx": [31.9974, -102.0779],
  "amarillo,tx": [35.222, -101.8313],
  "orlando,fl": [28.5383, -81.3792],
  "tampa,fl": [27.9506, -82.4572],
  "miami,fl": [25.7617, -80.1918],
  "naples,fl": [26.142, -81.7948],
  "west palm beach,fl": [26.7153, -80.0534],
  "jacksonville,fl": [30.3322, -81.6557],
  "tallahassee,fl": [30.4383, -84.2807],
  "pensacola,fl": [30.4213, -87.2169],
  "destin,fl": [30.3935, -86.4958],
  "atlanta,ga": [33.749, -84.388],
  "augusta,ga": [33.4735, -82.0105],
  "athens,ga": [33.9519, -83.3576],
  "savannah,ga": [32.0809, -81.0912],
  "charlotte,nc": [35.2271, -80.8431],
  "raleigh,nc": [35.7796, -78.6382],
  "durham,nc": [35.994, -78.8986],
  "chapel hill,nc": [35.9132, -79.0558],
  "winston-salem,nc": [36.0999, -80.2442],
  "charleston,sc": [32.7765, -79.9311],
  "columbia,sc": [34.0007, -81.0348],
  "clemson,sc": [34.6834, -82.8374],
  "greenville,sc": [34.8526, -82.394],
  "myrtle beach,sc": [33.6891, -78.8867],
  "nashville,tn": [36.1627, -86.7816],
  "knoxville,tn": [35.9606, -83.9207],
  "memphis,tn": [35.1495, -90.049],
  "mobile,al": [30.6954, -88.0399],
  "birmingham,al": [33.5186, -86.8104],
  "auburn,al": [32.6099, -85.4808],
  "tuscaloosa,al": [33.2098, -87.5692],
  "biloxi,ms": [30.396, -88.8853],
  "oxford,ms": [34.3665, -89.5192],
  "starkville,ms": [33.4504, -88.8184],
  "new orleans,la": [29.9511, -90.0715],
  "baton rouge,la": [30.4515, -91.1871],
  "lafayette,la": [30.2241, -92.0198],
  "lexington,ky": [38.0406, -84.5037],
  "louisville,ky": [38.2527, -85.7585],
  "chicago,il": [41.8781, -87.6298],
  "evanston,il": [42.0451, -87.6877],
  "champaign,il": [40.1164, -88.2434],
  "columbus,oh": [39.9612, -82.9988],
  "ann arbor,mi": [42.2808, -83.743],
  "east lansing,mi": [42.7369, -84.4839],
  "west lafayette,in": [40.4259, -86.9081],
  "bloomington,in": [39.1653, -86.5264],
  "notre dame,in": [41.7056, -86.2353],
  "madison,wi": [43.0731, -89.4012],
  "minneapolis,mn": [44.9778, -93.265],
  "iowa city,ia": [41.6611, -91.5302],
  "ames,ia": [42.0308, -93.6319],
  "omaha,ne": [41.2565, -95.9345],
  "lincoln,ne": [40.8136, -96.7026],
  "scottsbluff,ne": [41.8666, -103.6672],
  "kansas city,mo": [39.0997, -94.5786],
  "st. louis,mo": [38.627, -90.1994],
  "columbia,mo": [38.9517, -92.3341],
  "springfield,mo": [37.2089, -93.2923],
  "lawrence,ks": [38.9717, -95.2353],
  "manhattan,ks": [39.1836, -96.5717],
  "salina,ks": [38.8403, -97.6114],
  "wichita,ks": [37.6872, -97.3301],
  "tulsa,ok": [36.154, -95.9928],
  "norman,ok": [35.2226, -97.4395],
  "stillwater,ok": [36.1156, -97.0584],
  "fayetteville,ar": [36.0626, -94.1574],
  "little rock,ar": [34.7465, -92.2896],
  "albuquerque,nm": [35.0844, -106.6504],
  "las cruces,nm": [32.3199, -106.7637],
  "santa fe,nm": [35.687, -105.9378],
  "fargo,nd": [46.8772, -96.7898],
  "sioux falls,sd": [43.5446, -96.7311],
  "rapid city,sd": [44.0805, -103.231],
  "state college,pa": [40.7934, -77.86],
  "philadelphia,pa": [39.9526, -75.1652],
  "pittsburgh,pa": [40.4406, -79.9959],
  "bethlehem,pa": [40.6259, -75.3705],
  "newark,nj": [40.7357, -74.1724],
  "piscataway,nj": [40.5549, -74.4634],
  "storrs,ct": [41.8084, -72.2495],
  "new haven,ct": [41.3083, -72.9279],
  "providence,ri": [41.824, -71.4128],
  "boston,ma": [42.3601, -71.0589],
  "burlington,vt": [44.4759, -73.2121],
  "hanover,nh": [43.7022, -72.2896],
  "orono,me": [44.8831, -68.6719],
  "portland,me": [43.6591, -70.2568],
  "new york,ny": [40.7128, -74.006],
  "bethpage,ny": [40.7442, -73.4823],
  "ithaca,ny": [42.444, -76.5019],
  "syracuse,ny": [43.0481, -76.1474],
  "washington,dc": [38.9072, -77.0369],
  "richmond,va": [37.5407, -77.436],
  "charlottesville,va": [38.0293, -78.4767],
  "blacksburg,va": [37.2296, -80.4139],
  "williamsburg,va": [37.2707, -76.7075],
  "honolulu,hi": [21.3069, -157.8583],
};
