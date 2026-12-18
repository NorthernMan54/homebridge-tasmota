import { EventEmitter } from 'events';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { HomebridgeAPI } from 'homebridge';
import { mockMqttEmitter } from './__mocks__/Mqtt.js';
import { makeMockAPI, mockLog } from './__mocks__/mocks.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

const history = vi.hoisted(() => ({ appended: [] as any[] }));

vi.mock('../src/lib/Mqtt.js', async () => {
  const mod = await import('./__mocks__/Mqtt.js');
  return mod;
});

vi.mock('fakegato-history', () => ({
  default: () => class FakeGato {
    getInitialTime() {
      return 0;
    }
    addEntry(data: any) {
      const { time: _time, ...entry } = data;
      history.appended.push(entry);
    }
  },
}));

vi.useFakeTimers();

let api: HomebridgeAPI;
let platform: tasmotaPlatform;

function setup(config: Record<string, any> = {}) {
  mockMqttEmitter.removeAllListeners();
  history.appended.length = 0;
  api = makeMockAPI();
  platform = new tasmotaPlatform(mockLog, { name: 'Tasmota', cleanup: 0, debug: true, effects: false, ...config }, api);
  api.emit('didFinishLaunching');
}

function discover(type: string, id: string, config: Record<string, any>) {
  const full = {
    name: id,
    uniq_id: id,
    tasmotaType: type,
    stat_t: `tele/${id}/STATE`,
    avty_t: `tele/${id}/LWT`,
    pl_avail: 'Online',
    pl_not_avail: 'Offline',
    dev: { ids: [id] },
    val_tpl: '{{ value_json.V }}',
    ...config,
  };
  (mockMqttEmitter as EventEmitter).emit('Discovered', `homeassistant/${type}/${id}/config`, full);
  vi.runAllTimers();
}

function send(topic: string, message: unknown) {
  (mockMqttEmitter as EventEmitter).emit(topic, topic, Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)));
}
const sendTo = (id: string, message: unknown) => send(`tele/${id}/STATE`, message);

const read = (id: string, name: string) => (platform.services[id]?.service as any)
  .getCharacteristic((api.hap.Characteristic as any)[name]).value;

describe('Sensors', () => {
  beforeAll(() => setup());

  test('a °F sensor without a device class is converted to °C', () => {
    discover('sensor', 'fNoClass', { unit_of_meas: '°F' });
    sendTo('fNoClass', { V: 72 });
    expect(read('fNoClass', 'CurrentTemperature')).toBeCloseTo(22.2, 5);
  });

  test('a temperature sensor without a unit is treated as °C and updates', () => {
    discover('sensor', 'noUnit', { dev_cla: 'temperature' });
    sendTo('noUnit', { V: 21.4 });
    expect(read('noUnit', 'CurrentTemperature')).toBeCloseTo(21.4, 5);
  });

  test('a temperature sensor with a °F unit and a device class is still converted', () => {
    discover('sensor', 'fClass', { dev_cla: 'temperature', unit_of_meas: '°F' });
    sendTo('fClass', { V: 32 });
    expect(read('fClass', 'CurrentTemperature')).toBe(0);
  });

  test.each([
    [0, 1], [12, 1], [12.1, 2], [35.4, 2], [35.5, 3], [55.4, 3], [55.5, 4], [150.4, 4], [150.5, 5], [400, 5],
  ])('PM2.5 %s ug/m3 sets AirQuality %s', (pm, quality) => {
    discover('sensor', 'pm', { dev_cla: 'pm25', unit_of_meas: 'µg/m³' });
    sendTo('pm', { V: pm });
    expect(read('pm', 'AirParticulateDensity')).toBe(pm);
    expect(read('pm', 'AirQuality')).toBe(quality);
  });
});

describe('Binary sensors', () => {
  beforeAll(() => setup());

  test('a doorbell that sends ON/OFF triggers and releases', () => {
    discover('binary_sensor', 'bell', { dev_cla: 'doorbell', pl_on: 'ON', pl_off: 'OFF' });
    sendTo('bell', { V: 'ON' });
    expect(read('bell', 'ContactSensorState')).toBe(1);
    sendTo('bell', { V: 'OFF' });
    expect(read('bell', 'ContactSensorState')).toBe(0);
  });

  test.each([
    ['motion', 'MotionDetected', true, false],
    ['contact', 'ContactSensorState', 1, 0],
    ['door', 'ContactSensorState', 1, 0],
    ['moisture', 'LeakDetected', 1, 0],
  ])('%s honours a boolean payload_on', (cla, characteristic, on, off) => {
    const id = `bool_${cla}`;
    discover('binary_sensor', id, { dev_cla: cla, payload_on: true, payload_off: false });
    sendTo(id, { V: true });
    expect(read(id, characteristic)).toBe(on);
    sendTo(id, { V: false });
    expect(read(id, characteristic)).toBe(off);
  });

  test.each([
    ['numbers', 1, 0, 1, 0],
    ['strings', 'ON', 'OFF', 'ON', 'OFF'],
    ['numeric strings', '1', '0', 1, 0],
  ])('motion compares %s against payload_on/payload_off', (_n, plOn, plOff, sendOn, sendOff) => {
    const id = `motion_${_n}`.replace(/ /g, '_');
    discover('binary_sensor', id, { dev_cla: 'motion', payload_on: plOn, payload_off: plOff });
    sendTo(id, { V: sendOn });
    expect(read(id, 'MotionDetected')).toBe(true);
    sendTo(id, { V: sendOff });
    expect(read(id, 'MotionDetected')).toBe(false);
  });

  describe('off_delay', () => {
    let pir = '';
    let n = 0;
    beforeEach(() => {
      pir = `pir${n++}`;
      discover('binary_sensor', pir, { dev_cla: 'motion', pl_on: 'ON', pl_off: 'OFF', off_delay: 5 });
      sendTo(pir, { V: 'OFF' });
    });

    test('motion switches off after off_delay seconds', () => {
      sendTo(pir, { V: 'ON' });
      vi.advanceTimersByTime(4900);
      expect(read(pir, 'MotionDetected')).toBe(true);
      vi.advanceTimersByTime(200);
      expect(read(pir, 'MotionDetected')).toBe(false);
    });

    test('a new on restarts the delay', () => {
      sendTo(pir, { V: 'ON' });
      vi.advanceTimersByTime(3000);
      sendTo(pir, { V: 'ON' });
      vi.advanceTimersByTime(3000);
      expect(read(pir, 'MotionDetected')).toBe(true);
      vi.advanceTimersByTime(2100);
      expect(read(pir, 'MotionDetected')).toBe(false);
    });

    test('an off message clears the timer', () => {
      const before = vi.getTimerCount();
      sendTo(pir, { V: 'ON' });
      expect(vi.getTimerCount()).toBe(before + 1);
      sendTo(pir, { V: 'OFF' });
      expect(vi.getTimerCount()).toBe(before);
    });

    test('removing the service clears the timer', () => {
      sendTo(pir, { V: 'ON' });
      const service = platform.services[pir].service as any;
      const characteristic = service.getCharacteristic(api.hap.Characteristic.MotionDetected);
      platform.serviceCleanup(pir, platform.services[pir].accessory);
      vi.advanceTimersByTime(6000);
      expect(characteristic.value).toBe(true);
    });
  });
});

describe('Contact sensor history', () => {
  beforeAll(() => setup({ history: true }));

  test.each(['contact', 'door'])('%s is saved as door history with status', (cla) => {
    discover('binary_sensor', `h_${cla}`, { dev_cla: cla, pl_on: 'ON', pl_off: 'OFF' });
    history.appended.length = 0;
    sendTo(`h_${cla}`, { V: 'ON' });
    expect(history.appended).toEqual([{ status: 1 }]);
    sendTo(`h_${cla}`, { V: 'OFF' });
    expect(history.appended[1]).toEqual({ status: 0 });
  });

  test('motion is still saved as motion history', () => {
    discover('binary_sensor', 'h_motion', { dev_cla: 'motion', pl_on: 'ON', pl_off: 'OFF' });
    history.appended.length = 0;
    sendTo('h_motion', { V: 'ON' });
    expect(history.appended).toEqual([{ motion: 1 }]);
  });
});

describe('Removing a service', () => {
  beforeAll(() => setup());

  test('keeps other services on the same topic updating', () => {
    const shared = { stat_t: 'tele/shared/SENSOR', dev: { ids: ['shared'] } };
    discover('sensor', 'shared_t', { ...shared, dev_cla: 'temperature', unit_of_meas: '°C', val_tpl: '{{ value_json.T }}' });
    discover('sensor', 'shared_h', { ...shared, dev_cla: 'humidity', unit_of_meas: '%', val_tpl: '{{ value_json.H }}' });
    send('tele/shared/SENSOR', { T: 20, H: 40 });
    expect(read('shared_h', 'CurrentRelativeHumidity')).toBe(40);

    platform.serviceCleanup('shared_t', platform.services['shared_t'].accessory);
    expect(platform.services['shared_t']).toBeUndefined();

    send('tele/shared/SENSOR', { T: 21, H: 55 });
    expect(read('shared_h', 'CurrentRelativeHumidity')).toBe(55);
  });

  test('removes its own listeners', () => {
    discover('sensor', 'solo', { dev_cla: 'humidity', unit_of_meas: '%' });
    const count = mockMqttEmitter.listenerCount('tele/solo/STATE');
    expect(count).toBe(1);
    platform.serviceCleanup('solo', platform.services['solo'].accessory);
    expect(mockMqttEmitter.listenerCount('tele/solo/STATE')).toBe(0);
    expect(mockMqttEmitter.listenerCount('tele/solo/LWT')).toBe(0);
  });
});
