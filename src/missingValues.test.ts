import { EventEmitter } from 'events';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { HomebridgeAPI } from 'homebridge';
import { mockMqttEmitter } from './__mocks__/Mqtt.js';
import { makeMockAPI, mockLog } from './__mocks__/mocks.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

// --- Mocks ---

vi.mock('../src/lib/Mqtt.js', async () => {
  const mod = await import('./__mocks__/Mqtt.js');
  return mod;
});

vi.mock('fakegato-history', () => ({ default: () => class FakeGato { } }));

vi.useFakeTimers();

// --- Helpers ---

let api: HomebridgeAPI;
let platform: tasmotaPlatform;

function discover(type: string, id: string, config: Record<string, any>) {
  const full = {
    name: id,
    uniq_id: id,
    tasmotaType: type,
    stat_t: `tele/${id}/STATE`,
    avty_t: `tele/${id}/LWT`,
    pl_avail: 'Online',
    pl_not_avail: 'Offline',
    cmd_t: `cmnd/${id}/POWER`,
    dev: { ids: [id] },
    ...config,
  };
  (mockMqttEmitter as EventEmitter).emit('Discovered', `homeassistant/${type}/${id}/config`, full);
  vi.runAllTimers();
}

function send(id: string, message: unknown) {
  const topic = `tele/${id}/STATE`;
  (mockMqttEmitter as EventEmitter).emit(topic, topic, Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)));
}

const read = (id: string, name: string) => (platform.services[id]?.service as any)
  .getCharacteristic((api.hap.Characteristic as any)[name]).value;

// Messages that don't carry the value: key absent, device reporting null, not JSON
const WITHOUT_VALUE: [string, unknown][] = [
  ['the key is absent', { Time: '2026-12-16T20:00:00' }],
  ['the value is null', { Time: '2026-12-16T20:00:00', V: null }],
  ['the message is not JSON', 'garbled'],
];

// --- Tests ---

describe('A message without the value keeps the last state', () => {
  beforeAll(() => {
    mockMqttEmitter.removeAllListeners();
    api = makeMockAPI();
    platform = new tasmotaPlatform(mockLog, { name: 'Tasmota', cleanup: 0, debug: true, effects: false }, api);
    api.emit('didFinishLaunching');

    discover('sensor', 'tempC', { dev_cla: 'temperature', unit_of_meas: '°C', val_tpl: '{{ value_json.V }}' });
    discover('sensor', 'tempF', { dev_cla: 'temperature', unit_of_meas: '°F', val_tpl: '{{ value_json.V }}' });
    discover('sensor', 'humidity', { dev_cla: 'humidity', unit_of_meas: '%', val_tpl: '{{ value_json.V }}' });
    discover('sensor', 'lux', { dev_cla: 'illuminance', unit_of_meas: 'lx', val_tpl: '{{ value_json.V }}' });
    discover('sensor', 'co2', { dev_cla: 'co2', unit_of_meas: 'ppm', val_tpl: '{{ value_json.V }}' });
    discover('switch', 'switch', { val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF' });
    discover('switch', 'boolSwitch', { val_tpl: '{{ value_json.V }}', pl_on: true, pl_off: false });
    discover('binary_sensor', 'leak', { dev_cla: 'moisture', val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF' });
    discover('binary_sensor', 'motion', { dev_cla: 'motion', val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF' });
    discover('binary_sensor', 'door', { dev_cla: 'door', val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF' });
    discover('binary_sensor', 'contact', { dev_cla: 'contact', val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF' });
    discover('fan', 'fan', {
      val_tpl: '{{ value_json.V }}', pl_on: 'ON', pl_off: 'OFF', bri_cmd_t: 'cmnd/fan/Speed', bri_val_tpl: '{{ value_json.Speed }}',
    });
    discover('light', 'light', {
      val_tpl: '{{ value_json.V }}',
      pl_on: 'ON',
      pl_off: 'OFF',
      bri_cmd_t: 'cmnd/light/Dimmer',
      bri_stat_t: 'tele/light/STATE',
      bri_scl: 100,
      bri_val_tpl: '{{ value_json.Dimmer }}',
      hs_cmd_t: 'cmnd/light/HSBColor',
      hs_stat_t: 'tele/light/STATE',
      hs_val_tpl: '{{ value_json.HS }}',
      clr_temp_cmd_t: 'cmnd/light/CT',
      clr_temp_stat_t: 'tele/light/STATE',
      clr_temp_val_tpl: '{{ value_json.CT }}',
    });
    discover('light', 'rgb', {
      val_tpl: '{{ value_json.V }}',
      pl_on: 'ON',
      pl_off: 'OFF',
      rgb_cmd_t: 'cmnd/rgb/Color',
      rgb_stat_t: 'tele/rgb/STATE',
      rgb_val_tpl: '{{ value_json.Color }}',
    });
  });

  describe.each(WITHOUT_VALUE)('when %s', (_reason, message) => {
    test.each([
      ['tempC', 'CurrentTemperature', 70, 70],
      ['tempF', 'CurrentTemperature', 86, 30],
      ['humidity', 'CurrentRelativeHumidity', 45, 45],
      ['lux', 'CurrentAmbientLightLevel', 320, 320],
      ['co2', 'CarbonDioxideDetected', 1500, 1],
      ['switch', 'On', 'ON', true],
      ['boolSwitch', 'On', true, true],
      ['leak', 'LeakDetected', 'ON', 1],
      ['motion', 'MotionDetected', 'ON', true],
      ['door', 'ContactSensorState', 'ON', 1],
      ['contact', 'ContactSensorState', 'ON', 1],
      ['fan', 'On', 'ON', true],
      ['light', 'On', 'ON', true],
      ['rgb', 'On', 'ON', true],
    ])('%s', (id, characteristic, value, expected) => {
      send(id, { V: value });
      expect(read(id, characteristic)).toBe(expected);

      send(id, message);
      expect(read(id, characteristic)).toBe(expected);
    });
  });

  test('a fan message without the speed still updates on', () => {
    send('fan', { V: 'ON', Speed: 60 });
    send('fan', { V: 'OFF' });
    expect(read('fan', 'On')).toBe(false);
    expect(Number(read('fan', 'RotationSpeed'))).toBe(60);
  });

  test('a light message updates only what it carries', () => {
    send('light', { V: 'ON', Dimmer: 80, HS: '120,90', CT: 300 });
    send('light', { V: 'OFF' });
    expect(read('light', 'On')).toBe(false);
    expect(Number(read('light', 'Brightness'))).toBe(80);
    expect(Number(read('light', 'Hue'))).toBe(120);
    expect(Number(read('light', 'Saturation'))).toBe(90);
    expect(Number(read('light', 'ColorTemperature'))).toBe(300);

    send('light', { V: 'ON' });
    send('light', { Dimmer: 35 });
    expect(read('light', 'On')).toBe(true);
    expect(Number(read('light', 'Brightness'))).toBe(35);
  });

  test('an RGB light message without the colour keeps hue and saturation', () => {
    send('rgb', { V: 'ON', Color: '0,255,0' });
    send('rgb', { V: 'ON' });
    expect(Number(read('rgb', 'Hue'))).toBe(120);
    expect(Number(read('rgb', 'Saturation'))).toBe(100);
  });
});

describe('Real zero and off values still update', () => {
  test.each([
    ['tempC', 'CurrentTemperature', 20, 0, 0],
    ['tempF', 'CurrentTemperature', 72, 32, 0],
    ['humidity', 'CurrentRelativeHumidity', 45, 0, 0],
    ['switch', 'On', 'ON', 'OFF', false],
    ['boolSwitch', 'On', true, false, false],
    ['leak', 'LeakDetected', 'ON', 'OFF', 0],
    ['motion', 'MotionDetected', 'ON', 'OFF', false],
    ['door', 'ContactSensorState', 'ON', 'OFF', 0],
    ['contact', 'ContactSensorState', 'ON', 'OFF', 0],
    ['fan', 'On', 'ON', 'OFF', false],
    ['light', 'On', 'ON', 'OFF', false],
  ])('%s', (id, characteristic, before, value, expected) => {
    send(id, { V: before });
    send(id, { V: value });
    expect(read(id, characteristic)).toBe(expected);
  });
});
