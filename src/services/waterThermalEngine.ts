import {
  WeatherHourlyForecast,
  FishingLocation,
  FishingSession,
  WaterThermalAnalysis,
  ThermalTrend,
} from '../types';
import { deriveHistoricalWaterTemperatureProfile, HistoricalWaterTemperatureObservation } from './waterTemperatureHistory';
import { getAmsterdamDateKey, getAmsterdamHour, parseAppTimestamp } from '../utils/dateTime';

/**
 * Compacte KNMI/Keijman-benadering voor de uurlijkse warmtebalans van
 * goed gemengd zoet water. De meteorologische invoer komt uit de bestaande
 * Open-Meteo-cache; er wordt geen extra historische API-aanvraag gedaan.
 *
 * De KNMI-relatieve zonneschijnduur wordt benaderd met 1 - cloudCover/100,
 * terwijl de gemeten inkomende kortgolvige straling rechtstreeks wordt gebruikt.
 * Dit is een praktische benadering van de KNMI-parameterisatie, geen exacte
 * reproductie van de oorspronkelijke stationsberekening.
 */
const STEFAN_BOLTZMANN = 5.670374419e-8;
const WATER_VOLUMETRIC_HEAT_CAPACITY = 1000 * 4186;
const WATER_SURFACE_ALBEDO = 0.06;
const PSYCHROMETRIC_CONSTANT_HPA_PER_C = 0.66;

function saturationVapourPressureHpa(temperatureC: number): number {
  return 6.112 * Math.exp((17.67 * temperatureC) / (temperatureC + 243.5));
}

/** Stull-benadering; geldig voor normale buitenluchtcondities (RH circa 5–99%). */
function estimateWetBulbTemperatureC(temperatureC: number, relativeHumidity: number): number {
  const rh = Math.max(5, Math.min(99, relativeHumidity));
  return temperatureC * Math.atan(0.151977 * Math.sqrt(rh + 8.313659))
    + Math.atan(temperatureC + rh)
    - Math.atan(rh - 1.676331)
    + 0.00391838 * Math.pow(rh, 1.5) * Math.atan(0.023101 * rh)
    - 4.686035;
}

interface KnmiKeijmanForcing {
  equilibriumTemperatureC: number;
  timeConstantHours: number;
}

function calculateKnmiKeijmanForcing(
  sample: WeatherHourlyForecast,
  waterDepthM: number
): KnmiKeijmanForcing | null {
  const airC = sample.temperature;
  const windKmh = sample.windSpeed;
  const cloudCover = sample.cloudCover;
  const shortwave = sample.shortwaveRadiation;
  if (!Number.isFinite(airC) || airC < -30 || airC > 55 ||
      !Number.isFinite(windKmh) || windKmh < 0 || windKmh > 200 ||
      !Number.isFinite(cloudCover) || cloudCover < 0 || cloudCover > 100 ||
      typeof shortwave !== 'number' || !Number.isFinite(shortwave) || shortwave < 0 || shortwave > 1600 ||
      !Number.isFinite(waterDepthM) || waterDepthM <= 0) return null;

  let relativeHumidity: number | null = null;
  if (typeof sample.relativeHumidity === 'number' &&
      Number.isFinite(sample.relativeHumidity) &&
      sample.relativeHumidity >= 0 && sample.relativeHumidity <= 100) {
    relativeHumidity = sample.relativeHumidity;
  } else if (typeof sample.dewPoint === 'number' &&
      Number.isFinite(sample.dewPoint) && sample.dewPoint >= -50 && sample.dewPoint <= 50) {
    relativeHumidity = 100 * saturationVapourPressureHpa(sample.dewPoint) /
      saturationVapourPressureHpa(airC);
  }
  if (relativeHumidity === null || relativeHumidity < 5 || relativeHumidity > 100) return null;

  const wetBulbC = estimateWetBulbTemperatureC(airC, relativeHumidity);
  const airK = airC + 273.15;
  const wetBulbK = wetBulbC + 273.15;
  if (airK <= 0 || wetBulbK <= 0) return null;

  // Dampspanning en helling worden in hPa berekend (numeriek gelijk aan mbar).
  const actualVapourPressureHpa = saturationVapourPressureHpa(airC) * relativeHumidity / 100;
  const wetBulbSaturationPressure = saturationVapourPressureHpa(wetBulbC);
  const saturationSlope = 4098 * wetBulbSaturationPressure /
    Math.pow(wetBulbC + 237.3, 2);
  const sunshineFractionProxy = 1 - cloudCover / 100;
  const incomingShortwaveNet = (1 - WATER_SURFACE_ALBEDO) * shortwave;

  // KNMI W.R. 82-1, vergelijking (16), met gemeten kortgolvige straling
  // in plaats van de afgeleide extraterrestrische stralingscomponent.
  const longwaveLossAtWetBulb = STEFAN_BOLTZMANN * Math.pow(airK, 4)
    * (0.47 - 0.067 * Math.sqrt(actualVapourPressureHpa))
    * (0.2 + 0.8 * sunshineFractionProxy);
  const longwaveTemperatureCorrection = 4 * STEFAN_BOLTZMANN
    * Math.pow(airK, 3) * (wetBulbC - airC);
  const netRadiationAtWetBulb = incomingShortwaveNet
    - longwaveLossAtWetBulb + longwaveTemperatureCorrection;

  // Sweers-windfunctie zoals toegepast in KNMI W.R. 82-1:
  // Lv*f(u) = 4.4 + 1.82*u10 (W m-2 hPa-1).
  const windFunction = 4.4 + 1.82 * (windKmh / 3.6);
  const heatExchangeCoefficient = 4 * STEFAN_BOLTZMANN * Math.pow(wetBulbK, 3)
    + windFunction * (saturationSlope + PSYCHROMETRIC_CONSTANT_HPA_PER_C);
  if (!Number.isFinite(heatExchangeCoefficient) || heatExchangeCoefficient <= 0) return null;

  const equilibriumTemperatureC = wetBulbC + netRadiationAtWetBulb / heatExchangeCoefficient;
  const timeConstantHours = WATER_VOLUMETRIC_HEAT_CAPACITY * waterDepthM /
    heatExchangeCoefficient / 3600;
  if (!Number.isFinite(equilibriumTemperatureC) ||
      !Number.isFinite(timeConstantHours) || timeConstantHours <= 0) return null;

  return {
    equilibriumTemperatureC: Math.max(-2, Math.min(40, equilibriumTemperatureC)),
    timeConstantHours,
  };
}

/**
 * Integreert de Keijman-relaxatievergelijking over de beschikbare uren.
 * Geen ontbrekende uren worden ingevuld: een gat groter dan 3 uur maakt
 * deze modelrun ongeldig en laat de bestaande conservatieve fallback intact.
 */
function runKnmiKeijmanModel(
  initialWaterTemperatureC: number,
  weather: WeatherHourlyForecast[],
  waterDepthM: number,
  initialTimestampMs?: number
): { temperatureC: number; sampleCount: number } | null {
  if (!Number.isFinite(initialWaterTemperatureC) ||
      !Number.isFinite(waterDepthM) || waterDepthM <= 0 || weather.length < 6) return null;

  const ordered = [...weather].sort((a, b) =>
    (parseAppTimestamp(a.time)?.getTime() ?? Number.POSITIVE_INFINITY) -
    (parseAppTimestamp(b.time)?.getTime() ?? Number.POSITIVE_INFINITY)
  );
  const firstTimestamp = parseAppTimestamp(ordered[0].time)?.getTime() ?? Number.NaN;
  if (!Number.isFinite(firstTimestamp)) return null;

  let waterTemperature = initialWaterTemperatureC;
  let previousTimestamp = Number.isFinite(initialTimestampMs)
    ? initialTimestampMs as number
    : firstTimestamp - 3600000;
  let sampleCount = 0;

  for (const sample of ordered) {
    const timestamp = parseAppTimestamp(sample.time)?.getTime() ?? Number.NaN;
    if (!Number.isFinite(timestamp) || timestamp <= previousTimestamp) continue;
    const elapsedHours = (timestamp - previousTimestamp) / 3600000;
    if (elapsedHours > 3.25) return null;

    const forcing = calculateKnmiKeijmanForcing(sample, waterDepthM);
    if (!forcing) return null;
    const response = 1 - Math.exp(-elapsedHours / forcing.timeConstantHours);
    waterTemperature += (forcing.equilibriumTemperatureC - waterTemperature) * response;
    // Fysieke grens voor vloeibaar zoet water; bewust géén 4°C-vloer.
    waterTemperature = Math.max(0, Math.min(35, waterTemperature));
    previousTimestamp = timestamp;
    sampleCount++;
  }

  return sampleCount >= 6
    ? { temperatureC: waterTemperature, sampleCount }
    : null;
}

export interface ThermalAnalysisOptions {
  location?: FishingLocation;
  userMeasuredWaterTemp?: number | null;
  /** Physical instant of a manually supplied measurement; falls back to calculation time only when absent. */
  userMeasuredWaterTempAt?: string | null;
  historicalSessions?: FishingSession[];
  /** Exact instant (ISO timestamp) at which the water state is estimated. */
  targetTime?: string;
  forecastAsOf?: string | null;
  /** Known vertical depth of the target water-temperature measurement, in metres. */
  measurementDepthM?: number | null;
  /** @deprecated Use targetTime; hour-only targets cannot represent dates or DST safely. */
  targetHour?: number;
  currentDateRef?: Date;
  historicalWaterTemperatures?: HistoricalWaterTemperatureObservation[];
}

/**
 * Berekent de waarschijnlijke thermische ontwikkeling van het viswater
 * op basis van meerdaagse weersontwikkeling, zonnestraling, waterdiepte en thermische traagheid.
 */
export function analyzeWaterThermalDevelopment(
  targetDateStr: string,
  forecasts: WeatherHourlyForecast[],
  options?: ThermalAnalysisOptions
): WaterThermalAnalysis {
  const location = options?.location;
  const userMeasured = options?.userMeasuredWaterTemp;
  const historicalSessions = options?.historicalSessions || [];
  const currentDateRef = options?.currentDateRef;
  const historicalProfile = deriveHistoricalWaterTemperatureProfile(
    options?.historicalWaterTemperatures || [], location, targetDateStr, options?.measurementDepthM
  );

  // 1. Verzamel echte temperatuurmetingen voor exact dezelfde stek.
  // Een oudere meting blijft bruikbaar als startpunt voor een modelschatting,
  // maar wordt nooit als actuele meting voor een latere doeldag gepresenteerd.
  const targetDateMs = parseAppTimestamp(`${targetDateStr}T12:00:00`)?.getTime() ?? Date.UTC(
    Number(targetDateStr.slice(0, 4)), Number(targetDateStr.slice(5, 7)) - 1, Number(targetDateStr.slice(8, 10)), 11
  );
  const refMs = currentDateRef ? currentDateRef.getTime() : targetDateMs;
  const currentAmsterdamDate = currentDateRef ? getAmsterdamDateKey(currentDateRef) ?? '' : '';
  const targetIsCurrentDate = Boolean(currentDateRef && currentAmsterdamDate === targetDateStr);
  const parsedTargetTimeMs = options?.targetTime ? parseAppTimestamp(options.targetTime)?.getTime() ?? Number.NaN : Number.NaN;
  const hasValidTargetTime = Number.isFinite(parsedTargetTimeMs);
  // Een expliciet tijdstip is leidend. Zonder tijdstip blijft de bestaande dagbrede
  // referentie compatibel: nu voor vandaag, lokale-dagreferentie voor andere dagen.
  const estimationTargetMs = hasValidTargetTime
    ? parsedTargetTimeMs
    : targetIsCurrentDate && currentDateRef ? currentDateRef.getTime() : targetDateMs;
  const targetTimestamp = hasValidTargetTime ? new Date(parsedTargetTimeMs).toISOString() : null;
  const parsedForecastAsOf = options?.forecastAsOf ? parseAppTimestamp(options.forecastAsOf) : null;
  const forecastAsOf = parsedForecastAsOf?.toISOString() ?? null;
  const measurementCandidates: Array<{ temperature: number; timestampMs: number; source: 'current' | 'session' }> = [];

  if (typeof userMeasured === 'number' && Number.isFinite(userMeasured) && userMeasured >= 0 && userMeasured <= 35) {
    const suppliedMeasurementMs = options?.userMeasuredWaterTempAt
      ? parseAppTimestamp(options.userMeasuredWaterTempAt)?.getTime() ?? Number.NaN
      : refMs;
    if (Number.isFinite(suppliedMeasurementMs)) {
      measurementCandidates.push({ temperature: userMeasured, timestampMs: suppliedMeasurementMs, source: 'current' });
    }
  }

  if (location?.id) {
    for (const session of historicalSessions) {
      if (session.locationId !== location.id || session.isBenchmark === true) continue;
      if (typeof session.waterTemperature !== 'number' || !Number.isFinite(session.waterTemperature) ||
          session.waterTemperature < 0 || session.waterTemperature > 35 ||
          !session.waterTemperatureMeasuredAt || !parseAppTimestamp(session.waterTemperatureMeasuredAt) ||
          !session.waterTemperatureMeasurementSource || session.waterTemperatureMeasurementSource === 'unknown' ||
          !session.waterTemperatureMeasurementMethod || session.waterTemperatureMeasurementMethod === 'unknown') continue;
      const timestampMs = parseAppTimestamp(session.waterTemperatureMeasuredAt)?.getTime() ?? Number.NaN;
      if (!Number.isFinite(timestampMs)) continue;
      measurementCandidates.push({ temperature: session.waterTemperature, timestampMs, source: 'session' });
    }
  }

  // Een meting na het gevraagde tijdstip mag nooit als anker voor het verleden dienen.
  const usableAnchors = measurementCandidates
    .filter((measurement) => measurement.timestampMs <= estimationTargetMs)
    .sort((a, b) => b.timestampMs - a.timestampMs);
  const anchor = usableAnchors[0] ?? null;
  const anchorAgeHours = anchor
    ? Math.max(0, (estimationTargetMs - anchor.timestampMs) / 3600000)
    : null;
  // Bewaar de volledige herkomst van het laatst bekende meetanker, ook wanneer
  // de meting te oud is of de weersdekking onvoldoende is voor extrapolatie.
  const weatherSinceAnchor = anchor
    ? forecasts.filter((h) => {
        const t = parseAppTimestamp(h.time)?.getTime() ?? Number.NaN;
        return Number.isFinite(t) && t > anchor.timestampMs && t <= estimationTargetMs &&
          Number.isFinite(h.temperature) && h.temperature >= -30 && h.temperature <= 55;
      }).sort((a, b) =>
        (parseAppTimestamp(a.time)?.getTime() ?? Number.POSITIVE_INFINITY) -
        (parseAppTimestamp(b.time)?.getTime() ?? Number.POSITIVE_INFINITY)
      )
    : [];
  // Een oude sessiemeting wordt niet actueel enkel omdat de prognose voor vandaag is.
  // Alleen een expliciet bij deze prognoserun ingevoerde meting is actueel.
  // Sessiemetingen blijven historische ankers, ook wanneer ze pas kort geleden
  // zijn geregistreerd; bij herbeoordeling worden ze dus geëxtrapoleerd/geschat.
  // Een handmatige meting is alleen "actueel" op/voor het meetmoment.
  // Voor een toekomstig tijdstip wordt dezelfde meting een historisch anker
  // en wordt de ontwikkeling vanaf dat moment chronologisch doorgerekend.
  const isActualSituation = Boolean(
    anchor && anchor.source === 'current' &&
    (!currentDateRef || targetIsCurrentDate) &&
    estimationTargetMs <= refMs
  );
  const hasMeasured = isActualSituation;
  const measuredTemp = hasMeasured && anchor ? Math.round(anchor.temperature * 10) / 10 : null;

  // 2. Weergegevens voor de doeldag en omliggende dagen inspecteren.
  // Bij een expliciet doelmoment mogen uitsluitend uren tot en met dat moment
  // bijdragen aan de tijdstipgebonden thermische toestand. Zonder expliciet
  // doelmoment blijft de bestaande dagbrede prognoseweergave behouden.
  const targetDayForecasts = forecasts.filter((h) => {
    if (getAmsterdamDateKey(h.time) !== targetDateStr) return false;
    if (!hasValidTargetTime) return true;
    const timestampMs = parseAppTimestamp(h.time)?.getTime() ?? Number.NaN;
    return Number.isFinite(timestampMs) && timestampMs <= estimationTargetMs;
  });
  const dayTemperatureForecasts = targetDayForecasts.filter((h) => Number.isFinite(h.temperature) && h.temperature >= -30 && h.temperature <= 55);
  const expectedAnchorHours = anchorAgeHours === null ? 0 : Math.max(0, Math.floor(anchorAgeHours));
  let weatherCoverageRatio = expectedAnchorHours > 0
    ? Math.min(1, weatherSinceAnchor.length / expectedAnchorHours)
    : Math.min(1, dayTemperatureForecasts.length / 24);

  // Rolling vensters eindigen bij een expliciet doelmoment. Zonder expliciet
  // doelmoment behouden we de bestaande lokale-dagreferentie en intervalgrenzen.
  const targetTimeMs = hasValidTargetTime ? estimationTargetMs : targetDateMs;
  const past24hForecasts = forecasts.filter((h) => {
    const t = parseAppTimestamp(h.time)?.getTime() ?? Number.NaN;
    const inWindow = hasValidTargetTime
      ? t <= targetTimeMs && t > targetTimeMs - 24 * 3600000
      : t < targetTimeMs && t >= targetTimeMs - 24 * 3600000;
    return inWindow && Number.isFinite(h.temperature) && h.temperature >= -30 && h.temperature <= 55;
  });
  const past72hForecasts = forecasts.filter((h) => {
    const t = parseAppTimestamp(h.time)?.getTime() ?? Number.NaN;
    const inWindow = hasValidTargetTime
      ? t <= targetTimeMs && t > targetTimeMs - 72 * 3600000
      : t < targetTimeMs && t >= targetTimeMs - 72 * 3600000;
    return inWindow && Number.isFinite(h.temperature) && h.temperature >= -30 && h.temperature <= 55;
  });
  const hasPast24h = past24hForecasts.length >= 12;
  const hasPast72h = past72hForecasts.length >= 36;

  // Een vroeg doelmoment kan minder dan zes uren op de doeldag hebben.
  // Voldoende voorafgaande 72-uursdekking kan die daguren vervangen; toekomstige
  // uren van dezelfde dag worden nooit gebruikt om de dekking kunstmatig te vullen.
  if (dayTemperatureForecasts.length < 6 && !hasPast72h) {
    // Voor een thermische schatting zijn minimaal zes geldige uurtemperaturen op de doeldag nodig.
    if (dayTemperatureForecasts.length < 6) {
      const recentAnchorAgeHours = anchor ? Math.max(0, (estimationTargetMs - anchor.timestampMs) / 3600000) : null;
      const recentAnchorEstimate = anchor && recentAnchorAgeHours !== null && recentAnchorAgeHours <= 24
        ? Math.round(anchor.temperature * 10) / 10
        : null;
      return {
        trend: 'Onvoldoende gegevens',
        trendConfidence: 'Onvoldoende gegevens',
        targetTimestamp,
        forecastAsOf,
        hasMeasuredWaterTemp: hasMeasured,
        measuredWaterTemp: measuredTemp,
        estimatedWaterTemp: recentAnchorEstimate ?? historicalProfile?.baselineC ?? null,
        estimatedRange: recentAnchorEstimate !== null
          ? [Math.round((recentAnchorEstimate - 1.0) * 10) / 10, Math.round((recentAnchorEstimate + 1.0) * 10) / 10]
          : historicalProfile ? [historicalProfile.lowerC, historicalProfile.upperC] : null,
        waterTemperatureStatus: hasMeasured ? 'measured' : recentAnchorEstimate !== null ? 'estimated_from_measurement' : historicalProfile ? 'estimated_from_history' : 'unknown',
        anchorMeasurementTimestamp: anchor ? new Date(anchor.timestampMs).toISOString() : null,
        anchorAgeHours,
        weatherCoverageRatio,
        uncertaintyC: recentAnchorEstimate !== null ? 1.0 : historicalProfile?.uncertaintyC ?? null,
        historicalWaterTemperatureBaselineC: historicalProfile?.baselineC ?? null,
        historicalWaterTemperatureSamples: historicalProfile?.sampleCount ?? 0,
        historicalWaterTemperatureMeasurementDepthM: historicalProfile?.measurementDepthM ?? null,
        historicalWaterTemperatureSource: historicalProfile?.source ?? null,
        surfaceVsBulkNote: recentAnchorEstimate !== null ? 'Recente echte stekmeting als tijdelijk anker gebruikt; zonder weerdekking is geen betrouwbare verdere temperatuurontwikkeling te berekenen.' : historicalProfile ? 'Historisch seizoensprofiel is beschikbaar, maar zonder weerdekking kan geen actuele waterstratificatie worden berekend.' : 'Onvoldoende uurlijkse weergegevens beschikbaar om waterstratificatie te analyseren.',
        inertiaFactor: 'Gemiddeld',
        summaryRationale: recentAnchorEstimate !== null
          ? 'De recente watertemperatuurmeting geeft een bruikbaar kortetermijn-startpunt, maar de verdere ontwikkeling is onzeker door ontbrekende weergegevens.'
          : historicalProfile ? 'Geen actuele weerdekking; daarom wordt uitsluitend een seizoensprofiel uit echte historische watertemperatuurmetingen gebruikt.'
          : 'Er zijn onvoldoende betrouwbare weersgegevens of historische watertemperatuurmetingen om de thermische ontwikkeling te bepalen.',
        dataPointsAvailable: {
          past24hAvailable: false,
          past72hAvailable: false,
          solarRadiationIndication: 'Onvoldoende gegevens',
          windMixingInfluence: 'Onvoldoende gegevens',
          depthKnown: typeof location?.waterDepth === 'number' && Number.isFinite(location.waterDepth) && location.waterDepth > 0,
          waterDepthMeters: location?.waterDepth,
          historicalTemperatureSamples: historicalProfile?.sampleCount ?? 0,
        },
        prognosisImpactNote: recentAnchorEstimate !== null
          ? 'Korte-termijnschatting gebruikt de recente gemeten watertemperatuur met een ruime onzekerheidsmarge; weerontwikkeling ontbreekt.'
          : historicalProfile ? 'Historisch seizoensprofiel gebruikt; actuele weersontwikkeling ontbreekt.'
          : 'Geen thermische correctie toegepast wegens ontbrekende weerdata.'
      };
    }
  
  }

  // Kenmerken van de doeldag, uitsluitend tot het doelmoment.
  const dayTemps = dayTemperatureForecasts.map((h) => h.temperature);
  const preliminaryPast24Avg = hasPast24h
    ? past24hForecasts.reduce((sum, h) => sum + h.temperature, 0) / past24hForecasts.length
    : null;
  const preliminaryPast72Avg = hasPast72h
    ? past72hForecasts.reduce((sum, h) => sum + h.temperature, 0) / past72hForecasts.length
    : null;
  const dayAvg = dayTemps.length
    ? dayTemps.reduce((a, b) => a + b, 0) / dayTemps.length
    : preliminaryPast24Avg ?? preliminaryPast72Avg ?? 0;
  const dayMin = dayTemps.length ? Math.min(...dayTemps) : dayAvg;
  const dayMax = dayTemps.length ? Math.max(...dayTemps) : dayAvg;
  const validDayWind = targetDayForecasts.filter((h) => Number.isFinite(h.windSpeed) && h.windSpeed >= 0 && h.windSpeed <= 200);
  const validDayCloud = targetDayForecasts.filter((h) => Number.isFinite(h.cloudCover) && h.cloudCover >= 0 && h.cloudCover <= 100);
  const dayAvgWind = validDayWind.length ? validDayWind.reduce((a, b) => a + b.windSpeed, 0) / validDayWind.length : null;

  const past24Avg = preliminaryPast24Avg ?? dayAvg;
  const past72Avg = preliminaryPast72Avg ?? past24Avg;

  // 4. Waterdiepte en thermische traagheid
  const depth = location?.waterDepth;
  const isDepthKnown = typeof depth === 'number' && Number.isFinite(depth) && depth > 0;

  let inertiaFactor: 'Laag (snel reagerend)' | 'Gemiddeld' | 'Hoog (trage watermassa)';
  let responseWeight: number; // fractie per dag van de luchttemperatuur die doordringt
  if ((isDepthKnown && depth <= 1.4) || location?.waterType === 'Polder' || location?.waterType === 'Stadswater') {
    inertiaFactor = 'Laag (snel reagerend)';
    responseWeight = 0.45;
  } else if ((isDepthKnown && depth > 3.5) || location?.waterType === 'Plas/Zandafgraving') {
    inertiaFactor = 'Hoog (trage watermassa)';
    responseWeight = 0.18;
  } else {
    inertiaFactor = 'Gemiddeld';
    responseWeight = 0.28;
  }

  // Zonnestralingsindicatie (gebaseerd op bewolking overdag tussen 08:00 en 18:00)
  const daytimeHours = dayTemperatureForecasts.filter((h) => {
    const hour = getAmsterdamHour(h.time);
    return hour !== null && hour >= 8 && hour <= 18;
  });
  const daytimeCloudSamples = targetDayForecasts.filter((h) => {
    const hour = getAmsterdamHour(h.time);
    return hour !== null && hour >= 8 && hour <= 18 && Number.isFinite(h.cloudCover) && h.cloudCover >= 0 && h.cloudCover <= 100;
  });
  const daytimeCloudAvg = daytimeCloudSamples.length > 0 ? daytimeCloudSamples.reduce((s,h)=>s+h.cloudCover,0)/daytimeCloudSamples.length : null;
  const daytimeRadiationSamples = targetDayForecasts.filter((h) => {
    const hour = getAmsterdamHour(h.time);
    return hour !== null && hour >= 8 && hour <= 18 && Number.isFinite(h.shortwaveRadiation) && (h.shortwaveRadiation as number) >= 0 && (h.shortwaveRadiation as number) <= 1600;
  });
  const averageShortwaveRadiation = daytimeRadiationSamples.length >= 4
    ? daytimeRadiationSamples.reduce((sum, sample) => sum + (sample.shortwaveRadiation as number), 0) / daytimeRadiationSamples.length
    : null;

  let solarIndication: 'Sterk (zonnig)' | 'Matig (half bewolkt)' | 'Gering (zwaarbewolkt/mist)' | 'Onvoldoende gegevens';
  if (averageShortwaveRadiation !== null) {
    solarIndication = averageShortwaveRadiation >= 500 ? 'Sterk (zonnig)'
      : averageShortwaveRadiation >= 200 ? 'Matig (half bewolkt)' : 'Gering (zwaarbewolkt/mist)';
  } else if (daytimeCloudAvg === null) solarIndication = 'Onvoldoende gegevens';
  else if (daytimeCloudAvg <= 35) solarIndication = 'Sterk (zonnig)';
  else if (daytimeCloudAvg <= 70) solarIndication = 'Matig (half bewolkt)';
  else solarIndication = 'Gering (zwaarbewolkt/mist)';

  const humiditySamples = targetDayForecasts.filter((h) => Number.isFinite(h.relativeHumidity) && (h.relativeHumidity as number) >= 0 && (h.relativeHumidity as number) <= 100);
  const dewPointSamples = targetDayForecasts.filter((h) => Number.isFinite(h.dewPoint) && (h.dewPoint as number) >= -50 && (h.dewPoint as number) <= 50);
  const evaporationSamples = targetDayForecasts.filter((h) =>
    Number.isFinite(h.dewPoint) && Number.isFinite(h.temperature) &&
    (h.temperature - (h.dewPoint as number)) >= 0 && (h.temperature - (h.dewPoint as number)) <= 40
  );
  const meanDewPointDepression = evaporationSamples.length
    ? evaporationSamples.reduce((sum, h) => sum + h.temperature - (h.dewPoint as number), 0) / evaporationSamples.length
    : null;
  const meanRelativeHumidity = humiditySamples.length
    ? humiditySamples.reduce((sum, h) => sum + (h.relativeHumidity as number), 0) / humiditySamples.length
    : null;
  const evaporationPotential: 'hoog' | 'matig' | 'laag' | 'onbekend' = meanDewPointDepression === null
    ? 'onbekend'
    : meanDewPointDepression >= 8 && dayAvgWind !== null && dayAvgWind >= 9 && (meanRelativeHumidity === null || meanRelativeHumidity <= 65) ? 'hoog'
    : meanDewPointDepression >= 4 || (meanRelativeHumidity !== null && meanRelativeHumidity <= 65 && dayAvgWind !== null && dayAvgWind >= 9) ? 'matig' : 'laag';

  // Windmenging
  let windMixing: 'Sterke menging' | 'Matige menging' | 'Rustig' | 'Onvoldoende gegevens';
  if (dayAvgWind === null) windMixing = 'Onvoldoende gegevens';
  else if (dayAvgWind >= 20) windMixing = 'Sterke menging';
  else if (dayAvgWind >= 9) windMixing = 'Matige menging';
  else windMixing = 'Rustig';

  // 5. Bepaal thermische trend
  // Vergelijk 24h/72h verloop en dagelijkse amplitude (dagMax vs dagMin)
  const deltaDayToPast = dayAvg - past72Avg;
  const dailyRange = dayMax - dayMin;

  let trend: ThermalTrend;
  let trendConfidence: 'Onvoldoende gegevens' | 'Laag' | 'Matig' | 'Redelijk' | 'Hoog' = 'Matig';
  let summaryRationale = '';
  let surfaceVsBulkNote = '';

  // Analyse van specifieke scenario's:
  // Scenario A: Warme middag met koude nacht (grote dagelijkse amplitude >= 10°C)
  const isHighDiurnalSwing = dailyRange >= 10 && dayMin <= 6;

  // Scenario B: Eén warme dag na koude dagen (dagAvg veel hoger dan 72h avg, maar nog niet ingebed)
  const isSingleWarmDayLag = deltaDayToPast > 2.5 && !hasPast72h;

  if (deltaDayToPast >= 2.0 && past24Avg > past72Avg + 1.0) {
    // Aanhoudende opwarming
    trend = 'Waarschijnlijke opwarming';
    trendConfidence = hasPast72h ? (isDepthKnown ? 'Hoog' : 'Redelijk') : 'Matig';
    summaryRationale = `Meerdere warmere dagen op rij (${past72Avg.toFixed(1)} °C → ${dayAvg.toFixed(1)} °C gem.) zorgen voor geleidelijke warmteopname in het viswater.`;

    if (solarIndication === 'Sterk (zonnig)') {
      surfaceVsBulkNote = 'Krachtige instraling warmt de bovenste waterlaag merkbaar sneller op dan de diepere bulk; vissen kunnen zich in de warmere toplaag ophouden.';
    } else {
      surfaceVsBulkNote = 'Dichte bewolking zorgt voor diffuse, gelijkmatige opwarming zonder scherpe oppervlaktelaag-pieken.';
    }
  } else if (deltaDayToPast <= -2.0 || (past24Avg < past72Avg - 1.5 && dayMax < past72Avg)) {
    // Aanhoudende afkoeling
    trend = 'Waarschijnlijke afkoeling';
    trendConfidence = hasPast72h ? (isDepthKnown ? 'Hoog' : 'Redelijk') : 'Matig';
    summaryRationale = `Dalende luchttemperatuur en koudere nachten (${dayMin.toFixed(1)} °C min) onttrekken warmte aan het wateroppervlak.`;
    surfaceVsBulkNote =
      windMixing === 'Sterke menging'
        ? 'Sterke wind mengt het water continu door, waardoor de afkoeling snel de volledige watermassa bereikt.'
        : 'Afkoelend oppervlaktewater zakt door hogere dichtheid naar beneden (convectiemenging).';
  } else if (isHighDiurnalSwing) {
    // Warme middag met koude nacht
    trend = 'Ongeveer stabiel';
    trendConfidence = 'Redelijk';
    summaryRationale = `Warme middag (${dayMax.toFixed(1)} °C) compenseert de nachtelijke kou (${dayMin.toFixed(1)} °C); het 24-uurs daggemiddelde (${dayAvg.toFixed(1)} °C) blijft evenwichtig.`;
    surfaceVsBulkNote = 'Overdag warmt de bovenste 20-40 cm tijdelijk op, maar straalt \'s nachts weer af naar de koude lucht. De diepere waterlaag blijft nagenoeg ongewijzigd.';
  } else if (isSingleWarmDayLag && inertiaFactor === 'Hoog (trage watermassa)' && isDepthKnown) {
    trend = 'Ongeveer stabiel';
    trendConfidence = 'Matig';
    summaryRationale = `Een opwarmende dag (${dayMax.toFixed(1)} °C) heeft door de grote waterdiepte (${depth.toFixed(1)} m) nog weinig invloed op de diepe watermassa (thermische traagheid).`;
    surfaceVsBulkNote = 'Alleen de allerbovenste waterlaag kan bij windstil weer lokaal opwarmen; de rest van het water blijft stabiel koud.';
  } else {
    // Normale stabiele situatie
    trend = 'Ongeveer stabiel';
    trendConfidence = hasPast72h ? 'Redelijk' : 'Laag';
    summaryRationale = `Geleidelijk temperatuurverloop rond ${dayAvg.toFixed(1)} °C; geen abrupte warmte- of koude-inval verwacht.`;
    surfaceVsBulkNote = 'Geringe thermische gradiënt; temperatuurverschil tussen toplaag en bodem is minimaal.';
  }

  // 6. Geschatte watertemperatuur. Als een eerdere echte meting bestaat,
  // wordt die als beginwaarde gebruikt en stap voor stap aangepast met het weer
  // sinds de meting. Dit is een modelschatting, geen nieuwe meting.
  let estimatedWaterTemp: number | null = null;
  let estimatedRange: [number, number] | null = null;
  let usedMeasuredAnchor = false;
  let measurementAgeHours: number | null = null;
  let usedKnmiKeijmanModel = false;

  if (anchor && measuredTemp !== null) {
    estimatedWaterTemp = measuredTemp;
    estimatedRange = [Math.round((measuredTemp - 0.5) * 10) / 10, Math.round((measuredTemp + 0.5) * 10) / 10];
    usedMeasuredAnchor = true;
  } else if (anchor) {
    const elapsedSinceAnchorHours = anchorAgeHours ?? 0;
    measurementAgeHours = elapsedSinceAnchorHours;
    const orderedWeather = weatherSinceAnchor;

    const expectedHours = Math.max(0, Math.floor(elapsedSinceAnchorHours));
    const coverage = expectedHours === 0 ? 1 : Math.min(1, orderedWeather.length / expectedHours);
    weatherCoverageRatio = coverage;
    // Alleen een weer-gestuurde extrapolatie als het grootste deel van de periode
    // sinds de meting door uurlijkse data wordt afgedekt. Geen ontbrekende dagen invullen.
    const knmiResult = isDepthKnown && elapsedSinceAnchorHours <= 96 && coverage >= 0.65
      ? runKnmiKeijmanModel(anchor.temperature, orderedWeather, depth, anchor.timestampMs)
      : null;
    const knmiCoverage = expectedHours > 0 && knmiResult
      ? knmiResult.sampleCount / expectedHours
      : 0;

    if (knmiResult && knmiCoverage >= 0.65 &&
        knmiResult.sampleCount >= Math.min(6, expectedHours)) {
      estimatedWaterTemp = Math.round(knmiResult.temperatureC * 10) / 10;
      const uncertainty = 0.55 + elapsedSinceAnchorHours * 0.009 + (knmiCoverage < 0.85 ? 0.45 : 0);
      estimatedRange = [
        Math.round((knmiResult.temperatureC - uncertainty) * 10) / 10,
        Math.round((knmiResult.temperatureC + uncertainty) * 10) / 10,
      ];
      usedMeasuredAnchor = true;
      usedKnmiKeijmanModel = true;
    } else if (isDepthKnown && elapsedSinceAnchorHours <= 96 && coverage >= 0.65 &&
        orderedWeather.length >= Math.min(6, expectedHours)) {
      // Compatibiliteitsfallback voor oudere caches waarin vochtigheid of
      // kortgolvige straling ontbreekt. Complete weerdata gebruikt hierboven
      // de KNMI/Keijman-warmtebalans.
      let waterTemp = anchor.temperature;
      // Alleen een expliciet bekende waterdiepte bepaalt de thermische tijdconstante.
      // Bij onbekende diepte wordt geen standaarddiepte verzonnen.
      let timeConstantHours = depth <= 1.4 ? 54 : depth > 3.5 ? 150 : 96;
      if (location?.waterType === 'Polder' || location?.waterType === 'Stadswater') timeConstantHours *= 0.85;
      if (location?.waterType === 'Plas/Zandafgraving' && depth > 3.5) timeConstantHours *= 1.15;

      // Vooraf timestamps en prefix-sommen maken 24u/72u-gemiddelden O(n) in plaats
      // van bij ieder uur opnieuw de volledige reeks te filteren (O(n²)).
      const weatherTimes = orderedWeather.map((sample) => parseAppTimestamp(sample.time)?.getTime() ?? Number.NaN);
      const temperaturePrefix = [0];
      for (const sample of orderedWeather) {
        temperaturePrefix.push(temperaturePrefix[temperaturePrefix.length - 1] + sample.temperature);
      }
      let start24 = 0;
      let start72 = 0;

      for (let i = 0; i < orderedWeather.length; i++) {
        const hour = orderedWeather[i];
        const hourMs = weatherTimes[i];
        const previousMs = i === 0 ? anchor.timestampMs : weatherTimes[i - 1];
        const elapsedHours = Math.max(0, Math.min(3, (hourMs - previousMs) / 3600000));
        if (elapsedHours === 0) continue;

        const min24 = hourMs - 24 * 3600000;
        const min72 = hourMs - 72 * 3600000;
        while (start24 <= i && weatherTimes[start24] < min24) start24++;
        while (start72 <= i && weatherTimes[start72] < min72) start72++;

        const count24 = i - start24 + 1;
        const count72 = i - start72 + 1;
        const mean24 = count24 > 0
          ? (temperaturePrefix[i + 1] - temperaturePrefix[start24]) / count24
          : hour.temperature;
        const mean72 = count72 > 0
          ? (temperaturePrefix[i + 1] - temperaturePrefix[start72]) / count72
          : mean24;

        const cloud = Number.isFinite(hour.cloudCover) ? Math.max(0, Math.min(100, hour.cloudCover)) : null;
        const radiation = Number.isFinite(hour.shortwaveRadiation)
          ? Math.max(0, Math.min(1600, hour.shortwaveRadiation as number))
          : null;
        const solarAdjustment = radiation !== null
          ? (Math.min(1, radiation / 700)) * (hour.temperature > waterTemp ? 0.35 : 0.12)
          : cloud === null ? 0 : (1 - cloud / 100) * (hour.temperature > waterTemp ? 0.35 : 0.12);
        const equilibrium = mean24 * 0.65 + mean72 * 0.35 + solarAdjustment;
        const wind = Number.isFinite(hour.windSpeed) ? Math.max(0, hour.windSpeed) : null;
        const mixingMultiplier = wind === null ? 1 : wind >= 20 ? 0.82 : wind >= 9 ? 0.92 : 1.08;
        const alpha = 1 - Math.exp(-elapsedHours / (timeConstantHours * mixingMultiplier));
        waterTemp += (equilibrium - waterTemp) * alpha;
      }

      estimatedWaterTemp = Math.round(waterTemp * 10) / 10;
      const uncertainty = 0.45 + elapsedSinceAnchorHours * 0.009 + (coverage < 0.85 ? 0.45 : 0);
      estimatedRange = [
        Math.round((waterTemp - uncertainty) * 10) / 10,
        Math.round((waterTemp + uncertainty) * 10) / 10,
      ];
      usedMeasuredAnchor = true;
    } else if (elapsedSinceAnchorHours <= 24) {
      // Bij een recente meting en ontbrekende uurlijkse weerdekking: korte-termijn
      // stabiliteitsaanname met ruime marge, expliciet lage betrouwbaarheid.
      estimatedWaterTemp = Math.round(anchor.temperature * 10) / 10;
      estimatedRange = [
        Math.round((anchor.temperature - 1.0) * 10) / 10,
        Math.round((anchor.temperature + 1.0) * 10) / 10,
      ];
      usedMeasuredAnchor = true;
    }
  }

  if (estimatedWaterTemp === null && hasPast72h) {
    // Zonder lokaal meetanker is minimaal 72 uur geldige voorafgaande weerhistorie nodig.
    // Een enkele doeldag of korte luchttemperatuurreeks is geen verantwoorde waterprior.
    // Bij voldoende historie blijft dit een brede weather-driven modelschatting, geen meting.
    const weightCurrent = responseWeight;
    const weightPast = 1 - weightCurrent;
    const baseAirEquilibrium = weightPast * past72Avg + weightCurrent * dayAvg;
    let solarBonus = 0;
    if (isDepthKnown && depth <= 2.5) {
      if (averageShortwaveRadiation !== null) {
        // De bestaande diepte-afhankelijke correctie wordt geschaald met gemeten
        // kortgolvige instraling in plaats van alleen een bewolkingsproxy.
        const radiationFactor = Math.max(0, Math.min(1, averageShortwaveRadiation / 700));
        solarBonus = (depth <= 1.5 ? 0.8 : 0.4) * radiationFactor;
      } else if (solarIndication === 'Sterk (zonnig)') {
        solarBonus = depth <= 1.5 ? 0.8 : 0.4;
      }
    }
    const weatherEstimate = baseAirEquilibrium + solarBonus;
    let rawEstimate = weatherEstimate;
    const profileWeather = past72hForecasts.slice().sort((a, b) =>
      (parseAppTimestamp(a.time)?.getTime() ?? Number.POSITIVE_INFINITY) -
      (parseAppTimestamp(b.time)?.getTime() ?? Number.POSITIVE_INFINITY)
    );
    const profileInitialTimestamp = profileWeather.length
      ? (parseAppTimestamp(profileWeather[0].time)?.getTime() ?? Number.NaN) - 3600000
      : Number.NaN;
    const profileKnmiResult = historicalProfile && isDepthKnown && hasPast72h
      ? runKnmiKeijmanModel(
          historicalProfile.baselineC,
          profileWeather,
          depth,
          profileInitialTimestamp
        )
      : null;
    const profileKnmiCoverage = profileKnmiResult
      ? profileKnmiResult.sampleCount / Math.max(1, profileWeather.length)
      : 0;

    if (profileKnmiResult && profileKnmiCoverage >= 0.85) {
      // Een seizoensprofiel uit echte metingen op dezelfde meetdiepte levert
      // de beginconditie; de weerhistorie werkt die toestand fysisch bij.
      rawEstimate = profileKnmiResult.temperatureC;
      usedKnmiKeijmanModel = true;
    } else if (anchor && !isDepthKnown && anchorAgeHours !== null && anchorAgeHours <= 96) {
      // Bij onbekende diepte blijft een recente lokale meting het startpunt.
      rawEstimate = anchor.temperature + (weatherEstimate - past72Avg);
      usedMeasuredAnchor = true;
    } else if (historicalProfile) {
      // Conservatieve fallback voor oudere weer-caches zonder alle KNMI-invoer.
      rawEstimate = historicalProfile.baselineC + (weatherEstimate - past72Avg);
    }
    estimatedWaterTemp = Math.round(rawEstimate * 10) / 10;
    // Zonder lokale meting/anker of historisch waterprofiel ontbreekt een
    // onafhankelijke waterreferentie. De weerafgeleide puntwaarde blijft als
    // indicatie beschikbaar, maar een smalle numerieke range zou schijnzekerheid
    // geven: luchttemperatuur alleen begrenst de werkelijke watertemperatuur niet.
    const hasWaterReference = Boolean(historicalProfile || (
      anchor && !isDepthKnown && anchorAgeHours !== null && anchorAgeHours <= 96
    ));
    if (hasWaterReference) {
      const margin = Math.max((isDepthKnown && depth > 3.0 ? 1.5 : 1.0) + (!isDepthKnown ? 0.5 : 0) +
        (anchor && !isDepthKnown ? 0.5 : 0), historicalProfile?.uncertaintyC ?? 0);
      estimatedRange = [
        Math.round(Math.min(rawEstimate - margin, historicalProfile?.lowerC ?? rawEstimate - margin) * 10) / 10,
        Math.round(Math.max(rawEstimate + margin, historicalProfile?.upperC ?? rawEstimate + margin) * 10) / 10,
      ];
    } else {
      estimatedRange = null;
      summaryRationale += ' Dit is uitsluitend een indicatieve weerafgeleide schatting: zonder lokale watermeting of historisch waterprofiel wordt geen numerieke onzekerheidsmarge getoond.';
    }
    if (historicalProfile) {
      summaryRationale += ` Historisch seizoensprofiel: ${historicalProfile.baselineC.toFixed(1)} °C uit ${historicalProfile.sampleCount} echte metingen (${historicalProfile.source === 'same_location' ? 'dezelfde stek' : 'vergelijkbare wateren'}).`;
      surfaceVsBulkNote += ' De historische referentie is een gemeten seizoensprofiel en geen actuele meting.';
    }
  }

  if (estimatedWaterTemp === null && historicalProfile) {
    estimatedWaterTemp = historicalProfile.baselineC;
    estimatedRange = [historicalProfile.lowerC, historicalProfile.upperC];
    summaryRationale = 'Onvoldoende voorafgaande weershistorie; de temperatuur is daarom uitsluitend gebaseerd op het seizoensprofiel uit echte historische metingen.';
    surfaceVsBulkNote = 'Historisch seizoensprofiel geeft een referentie voor dit watertype/deze stek, maar beschrijft geen actuele oppervlaktelaag of waterkolom.';
  }

  if (usedKnmiKeijmanModel) {
    summaryRationale += ' De uurlijkse warmteontwikkeling is berekend met de KNMI/Keijman-relaxatiemethode op basis van straling, luchtvochtigheid, wind en waterdiepte.';
    surfaceVsBulkNote += ' De berekening is een compacte, goed-gemengd-waterbenadering; lokale seizoensmetingen op de gekozen meetdiepte blijven leidend voor zomer- en winterstratificatie.';
  }

  if (evaporationPotential !== 'onbekend') {
    summaryRationale += ` Verdampingspotentieel op basis van dauwpunt en wind: ${evaporationPotential}.`;
  }

  // 7. Behoedzame invloed op visprognose (Sectie 10)
  let prognosisImpactNote = '';
  if (hasMeasured && measuredTemp !== null) {
    prognosisImpactNote = `Gebruikt gemeten watertemperatuur (${measuredTemp} °C) als directe biologische invoer voor de actuele situatie.`;
  } else if (anchor && estimatedWaterTemp !== null && usedMeasuredAnchor) {
    prognosisImpactNote = `Prognose gebruikt een modelschatting (~${estimatedWaterTemp} °C), verankerd aan de laatste echte stekmeting van ${anchor.temperature.toFixed(1)} °C (${Math.round((estimationTargetMs - anchor.timestampMs) / 3600000)} uur eerder) en aangepast met de beschikbare weersontwikkeling.`;
  } else if (historicalProfile && estimatedWaterTemp !== null) {
    prognosisImpactNote = `Modelschatting combineert weersontwikkeling met een historisch seizoensprofiel van ${historicalProfile.sampleCount} echte metingen; dit is geen actuele meting.`;
  } else if (estimatedWaterTemp !== null) {
    prognosisImpactNote = 'Indicatieve weerafgeleide watertemperatuurschatting zonder lokale waterreferentie; de absolute temperatuur heeft daarom een hoge, niet-gekwantificeerde onzekerheid.';
  } else if (trend === 'Waarschijnlijke opwarming') {
    prognosisImpactNote = 'Opwarming stimuleert foerageergedrag, met name in ondiepe en zonbeschenen oeverzones.';
  } else if (trend === 'Waarschijnlijke afkoeling') {
    prognosisImpactNote = 'Afkoeling kan vis aanzetten tot kortere bijtperiodes of verplaatsing naar diepere, stabielere waterlagen.';
  } else {
    prognosisImpactNote = trend === 'Ongeveer stabiel' ? 'Stabiele thermische omstandigheden bieden constante foerageerpatronen zonder plotselinge omslag.' : 'Onvoldoende gegevens voor een betrouwbare thermische duiding.';
  }

  return {
    trend,
    trendConfidence,
    targetTimestamp,
    forecastAsOf,
    hasMeasuredWaterTemp: hasMeasured,
    measuredWaterTemp: measuredTemp,
    estimatedWaterTemp,
    estimatedRange,
    waterTemperatureStatus: hasMeasured ? 'measured' : anchor && usedMeasuredAnchor ? 'estimated_from_measurement' : estimatedWaterTemp !== null && historicalProfile ? 'estimated_from_history' : estimatedWaterTemp !== null ? 'estimated_from_weather' : 'unknown',
    anchorMeasurementTimestamp: anchor ? new Date(anchor.timestampMs).toISOString() : null,
    anchorAgeHours,
    weatherCoverageRatio,
    uncertaintyC: estimatedRange ? Math.round(((estimatedRange[1] - estimatedRange[0]) / 2) * 10) / 10 : null,
    historicalWaterTemperatureBaselineC: historicalProfile?.baselineC ?? null,
    historicalWaterTemperatureSamples: historicalProfile?.sampleCount ?? 0,
    historicalWaterTemperatureMeasurementDepthM: historicalProfile?.measurementDepthM ?? null,
    historicalWaterTemperatureSource: historicalProfile?.source ?? null,
    surfaceVsBulkNote,
    inertiaFactor,
    summaryRationale,
    dataPointsAvailable: {
      past24hAvailable: hasPast24h,
      past72hAvailable: hasPast72h,
      solarRadiationIndication: solarIndication,
      solarRadiationAvailable: daytimeRadiationSamples.length >= 4,
      humidityAvailable: humiditySamples.length >= 6,
      dewPointAvailable: dewPointSamples.length >= 6,
      evaporationPotential,
      historicalTemperatureSamples: historicalProfile?.sampleCount ?? 0,
      windMixingInfluence: windMixing,
      depthKnown: isDepthKnown,
      waterDepthMeters: isDepthKnown ? depth : undefined,
    },
    prognosisImpactNote,
  };
}