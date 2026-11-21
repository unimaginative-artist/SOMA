import { createHash } from 'node:crypto';

const US_STATES = {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
    CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
    KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
    MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri',
    MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
    NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
    OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
    SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
    VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
    DC: 'District of Columbia'
};

const WMO_CODES = {
    0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Depositing rime fog',
    51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle',
    56: 'Light freezing drizzle', 57: 'Dense freezing drizzle',
    61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain',
    66: 'Light freezing rain', 67: 'Heavy freezing rain',
    71: 'Slight snow fall', 73: 'Moderate snow fall', 75: 'Heavy snow fall', 77: 'Snow grains',
    80: 'Slight rain showers', 81: 'Moderate rain showers', 82: 'Violent rain showers',
    85: 'Slight snow showers', 86: 'Heavy snow showers',
    95: 'Thunderstorm', 96: 'Thunderstorm with slight hail', 99: 'Thunderstorm with heavy hail'
};

const fToC = f => Math.round(((Number(f) - 32) * 5 / 9) * 10) / 10;

export function parseLocationQuery(raw = '') {
    const cleaned = String(raw || '')
        .replace(/\b(?:current|local|today['’]?s?|tonight['’]?s?|tomorrow['’]?s?|weekly|hourly|weather|forecast|temperature|conditions?)\b/gi, ' ')
        .replace(/^(?:\s*(?:in|for|at|around|near)\s+)+/i, '')
        .replace(/[?!.;]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return { city: '', region: null, stateName: null, normalized: '' };

    const commaParts = cleaned.split(',').map(p => p.trim()).filter(Boolean);
    if (commaParts.length >= 2) {
        const city = commaParts[0];
        const regionRaw = commaParts[1].replace(/\./g, '').trim();
        const stateName = US_STATES[regionRaw.toUpperCase()] || null;
        return { city, region: regionRaw, stateName, normalized: `${city}, ${regionRaw}` };
    }

    const trailingState = cleaned.match(/^(.+?)\s+([A-Za-z]{2})$/);
    if (trailingState) {
        const code = trailingState[2].toUpperCase();
        if (US_STATES[code]) {
            const city = trailingState[1].trim();
            return { city, region: code, stateName: US_STATES[code], normalized: `${city}, ${code}` };
        }
    }

    for (const [code, fullName] of Object.entries(US_STATES)) {
        const re = new RegExp(`^(.+?)\\s+${fullName.replace(/\s+/g, '\\s+')}$`, 'i');
        const m = cleaned.match(re);
        if (m) return { city: m[1].trim(), region: code, stateName: fullName, normalized: `${m[1].trim()}, ${fullName}` };
    }

    return { city: cleaned, region: null, stateName: null, normalized: cleaned };
}

export async function lookupLiveWeather({ location, days = 3, signal, fetchImpl = fetch } = {}) {
    if (process.env.SOMA_LOCAL_ONLY === 'true') {
        throw new Error('Local-only mode blocks external weather lookup.');
    }
    const parsed = parseLocationQuery(location);
    if (!parsed.city) {
        throw new Error('A city or location name is required for weather_lookup (e.g. "Pittsburgh, PA").');
    }

    const timeout = AbortSignal.timeout(10000);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const candidates = [parsed.city, parsed.normalized].filter((v, idx, arr) => v && arr.indexOf(v) === idx);
    let places = [];
    for (const query of candidates) {
        const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=10&language=en&format=json`;
        const geoRes = await fetchImpl(geoUrl, { signal: reqSignal, headers: { Accept: 'application/json' } });
        if (!geoRes.ok) throw new Error(`Geocoding service HTTP ${geoRes.status}`);
        const geoData = await geoRes.json();
        if (Array.isArray(geoData?.results) && geoData.results.length > 0) {
            places = geoData.results;
            break;
        }
    }
    if (!places.length) {
        throw new Error(`Could not resolve coordinates for location "${location}".`);
    }

    const regionLower = (parsed.stateName || parsed.region || '').toLowerCase();
    const place = (regionLower && places.find(p =>
        String(p.admin1 || '').toLowerCase() === regionLower ||
        String(p.country || '').toLowerCase() === regionLower ||
        String(p.country_code || '').toLowerCase() === regionLower ||
        (parsed.stateName && String(p.country_code || '').toUpperCase() === 'US' && String(p.admin1 || '').toLowerCase().includes(regionLower))
    )) || places[0];

    const forecastDays = Math.min(7, Math.max(1, Number(days) || 3));
    const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}`
        + `&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m`
        + `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max`
        + `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=auto&forecast_days=${forecastDays}`;

    const wxRes = await fetchImpl(forecastUrl, { signal: reqSignal, headers: { Accept: 'application/json' } });
    if (!wxRes.ok) throw new Error(`Weather forecast API HTTP ${wxRes.status}`);
    const wx = await wxRes.json();
    if (!wx?.current) throw new Error('Weather API returned incomplete payload.');

    const label = [place.name, place.admin1, place.country_code || place.country].filter(Boolean).join(', ');
    const cur = wx.current;
    const curCondition = WMO_CODES[cur.weather_code] || `Weather code ${cur.weather_code}`;
    const dailyRows = (wx.daily?.time || []).map((date, idx) => {
        const code = wx.daily.weather_code?.[idx];
        const highF = wx.daily.temperature_2m_max?.[idx];
        const lowF = wx.daily.temperature_2m_min?.[idx];
        const precipProb = wx.daily.precipitation_probability_max?.[idx];
        const precipIn = wx.daily.precipitation_sum?.[idx];
        const maxWind = wx.daily.wind_speed_10m_max?.[idx];
        return {
            date,
            condition: WMO_CODES[code] || `Code ${code}`,
            highF, lowF, highC: fToC(highF), lowC: fToC(lowF),
            precipProbabilityPct: precipProb ?? null,
            precipInches: precipIn ?? null,
            maxWindMph: maxWind ?? null
        };
    });

    const lines = [
        `Verified Live Weather for ${label} (timezone: ${wx.timezone || 'local'}, observed: ${cur.time}):`,
        `Current Conditions: ${curCondition}, ${cur.temperature_2m}°F (${fToC(cur.temperature_2m)}°C), feels like ${cur.apparent_temperature}°F (${fToC(cur.apparent_temperature)}°C).`,
        `Humidity: ${cur.relative_humidity_2m}% | Wind: ${cur.wind_speed_10m} mph (gusts ${cur.wind_gusts_10m} mph) | Current precipitation: ${cur.precipitation} in.`,
        `Daily Forecast:`,
        ...dailyRows.map((d, idx) => `- ${idx === 0 ? `Today (${d.date})` : idx === 1 ? `Tomorrow (${d.date})` : d.date}: ${d.condition}, High ${d.highF}°F (${d.highC}°C) / Low ${d.lowF}°F (${d.lowC}°C), precip chance ${d.precipProbabilityPct ?? 0}%, max wind ${d.maxWindMph ?? 'n/a'} mph`)
    ];
    const content = lines.join('\n');

    return {
        success: true,
        status: 'read',
        evidenceType: 'web_content',
        backend: 'weather_lookup',
        url: forecastUrl,
        location: label,
        coordinates: { latitude: place.latitude, longitude: place.longitude },
        timezone: wx.timezone || null,
        current: {
            observedAt: cur.time,
            condition: curCondition,
            temperatureF: cur.temperature_2m,
            temperatureC: fToC(cur.temperature_2m),
            feelsLikeF: cur.apparent_temperature,
            humidityPct: cur.relative_humidity_2m,
            windMph: cur.wind_speed_10m,
            windGustsMph: cur.wind_gusts_10m,
            precipitationInches: cur.precipitation
        },
        forecast: dailyRows,
        content,
        truncated: false,
        readAt: new Date().toISOString(),
        contentHash: createHash('sha256').update(content).digest('hex'),
        coverage: 'Live meteorological observation and forecast from Open-Meteo'
    };
}
