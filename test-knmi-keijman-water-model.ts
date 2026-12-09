import { analyzeWaterThermalDevelopment } from './src/services/waterThermalEngine';
import { FishingLocation, FishingSession, WeatherHourlyForecast } from './src/types';
import { HistoricalWaterTemperatureObservation } from './src/services/waterTemperatureHistory';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`PASS: ${message}`);
}

const location: FishingLocation = {
  id: 'knmi-test-spot',
  name: 'Testwater',
  waterDepth: 1.5,
  waterType: 'Polder',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const anchor: FishingSession = {
  id: 'knmi-anchor',
  locationId: location.id,
  startTime: '2026-07-01T00:00:00.000Z',
  outcome: 'unknown',
  waterTemperature: 15,
  waterTemperatureMeasuredAt: '2026-07-01T00:00:00.000Z',
  waterTemperatureMeasurementSource: 'manual',
  waterTemperatureMeasurementMethod: 'thermometer',
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
};

function makeWeather(
  shortwavePeak: number,
  options: { temperature?: number; humidity?: number; cloud?: number; wind?: number } = {}
): WeatherHourlyForecast[] {
  const result: WeatherHourlyForecast[] = [];
  const start = Date.parse('2026-07-01T01:00:00.000Z');
  for (let hour = 0; hour < 84; hour++) {
    const timestamp = start + hour * 3600000;
    const utcHour = new Date(timestamp).getUTCHours();
    const daylight = Math.max(0, Math.sin(Math.PI * (utcHour - 6) / 12));
    const temperature = options.temperature ?? 20;
    const humidity = options.humidity ?? 60;
    const dewPoint = temperature - (100 - humidity) / 5;
    result.push({
      time: new Date(timestamp).toISOString(),
      temperature,
      relativeHumidity: humidity,
      dewPoint,
      shortwaveRadiation: shortwavePeak * daylight,
      pressure: 1015,
      windSpeed: options.wind ?? 10,
      windDirection: 180,
      windDirectionText: 'Z',
      precipitation: 0,
      precipitationProbability: 0,
      cloudCover: options.cloud ?? 25,
      weatherCode: 1,
    });
  }
  return result;
}

function estimate(
  forecasts: WeatherHourlyForecast[],
  sessions: FishingSession[] = [anchor],
  historicalWaterTemperatures?: HistoricalWaterTemperatureObservation[],
  measurementDepthM?: number
) {
  return analyzeWaterThermalDevelopment('2026-07-04', forecasts, {
    location,
    historicalSessions: sessions,
    historicalWaterTemperatures,
    measurementDepthM,
    targetTime: '2026-07-04T12:00:00.000Z',
    currentDateRef: new Date('2026-07-01T00:00:00.000Z'),
  });
}

const sunny = estimate(makeWeather(600));
const noSun = estimate(makeWeather(0));
assert(sunny.waterTemperatureStatus === 'estimated_from_measurement',
  'Een eerdere lokale meting blijft als historisch anker herkenbaar');
assert(sunny.estimatedWaterTemp !== null && sunny.estimatedWaterTemp > 15,
  'De warmtebalans werkt een lokale startmeting geleidelijk bij');
assert(sunny.summaryRationale.includes('KNMI/Keijman'),
  'Complete uurlijkse weerdata activeert de KNMI/Keijman-berekening');
const sunnyTemp = sunny.estimatedWaterTemp;
const noSunTemp = noSun.estimatedWaterTemp;
assert(noSunTemp !== null && sunnyTemp !== null && sunnyTemp > noSunTemp + 0.5,
  'Meer inkomende zonnestraling geeft bij gelijke overige omstandigheden meer warmteopname');

const seasonalMeasurements: HistoricalWaterTemperatureObservation[] = [
  { locationId: location.id, temperatureC: 15.5, timestamp: '2026-06-03T10:00:00.000Z', measurementSource: 'manual', measurementMethod: 'thermometer', measurementDepthM: 0.5 },
  { locationId: location.id, temperatureC: 16.0, timestamp: '2026-06-12T10:00:00.000Z', measurementSource: 'manual', measurementMethod: 'thermometer', measurementDepthM: 0.5 },
  { locationId: location.id, temperatureC: 16.5, timestamp: '2026-06-22T10:00:00.000Z', measurementSource: 'manual', measurementMethod: 'thermometer', measurementDepthM: 0.5 },
];
const seasonal = estimate(makeWeather(300), [], seasonalMeasurements, 0.5);
assert(seasonal.waterTemperatureStatus === 'estimated_from_history',
  'Een seizoensprofiel uit echte metingen kan zonder recente anker-sessie worden gebruikt');
assert(seasonal.historicalWaterTemperatureSamples === 3 &&
  seasonal.historicalWaterTemperatureMeasurementDepthM === 0.5,
  'Het historische profiel bewaart meetaantal en meetdiepte');
assert(seasonal.summaryRationale.includes('KNMI/Keijman'),
  'De KNMI/Keijman-warmtebalans start vanuit het lokale seizoensprofiel');

const missingInputs = makeWeather(0).map((sample) => ({
  ...sample,
  relativeHumidity: undefined,
  dewPoint: undefined,
  shortwaveRadiation: undefined,
}));
const conservativeFallback = estimate(missingInputs);
assert(conservativeFallback.estimatedWaterTemp !== null,
  'Oudere weerscache zonder nieuwe modelinvoer behoudt de bestaande fallback');

console.log('KNMI/Keijman water model tests: all passed');
