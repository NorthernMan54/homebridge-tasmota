import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mockMqttEmitter } from './__mocks__/Mqtt.js';
import { makeMockAPI } from './__mocks__/mocks.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

vi.mock('../src/lib/Mqtt.js', async () => await import('./__mocks__/Mqtt.js'));
vi.mock('fakegato-history', () => ({ default: () => class FakeGato { } }));

const HOUR = 3600 * 1000;
const mqtt = mockMqttEmitter as any;
const common = { avty_t: 'tele/x/LWT', pl_avail: 'Online', pl_not_avail: 'Offline', dev: { ids: ['x'] }, stat_t: 'tele/x/STATE', cmd_t: 'cmnd/x/POWER', pl_on: 'ON', pl_off: 'OFF', val_tpl: '{{value_json.POWER}}' };
const outlet = { ...common, name: 'Lamp', uniq_id: 'x_RL_1' };
const garage = { ...common, name: 'Garage', uniq_id: 'x_GD_1' };
const light = { ...common, name: 'Light', uniq_id: 'x_LI_1', bri_cmd_t: 'cmnd/x/Dimmer', bri_stat_t: 'tele/x/STATE', bri_scl: 100, bri_val_tpl: '{{value_json.Dimmer}}', hs_cmd_t: 'cmnd/x/HSBColor', hs_stat_t: 'tele/x/STATE', hs_val_tpl: '{{value_json.HSBColor}}' };
const fan = { ...common, name: 'Fan', uniq_id: 'x_FN_1' };

describe('certification', () => {
  let api: any;
  let platform: any;
  let log: any;

  function start(config = {}) {
    mqtt.removeAllListeners();
    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    api = makeMockAPI();
    platform = new tasmotaPlatform(log, { name: 'Tasmota', ...config } as any, api);
    api.emit('didFinishLaunching');
  }

  function discover(type: string, config: any) {
    (mqtt as EventEmitter).emit('Discovered', `homeassistant/${type}/x/config`, { ...config, tasmotaType: type });
    vi.advanceTimersByTime(300);
  }

  const characteristic = (uniq_id: string, name: string) => platform.services[uniq_id].service.getCharacteristic(name);

  async function set(uniq_id: string, name: string, value: any) {
    const result = characteristic(uniq_id, name).handleSetRequest(value).then(() => 'ok', (e: any) => e);
    await vi.advanceTimersByTimeAsync(1000);
    return await result;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(mqtt, 'sendMessage');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('cleanup', () => {
    test('never removes a device by default', () => {
      start();
      discover('switch', outlet);
      mqtt.emit('tele/x/STATE', 'tele/x/STATE', Buffer.from('{"POWER":"ON"}')); // starts the timer
      vi.advanceTimersByTime(500 * HOUR);
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    });

    test('removes a silent device when asked to', () => {
      start({ cleanup: 24 });
      discover('switch', outlet);
      mqtt.emit('tele/x/STATE', 'tele/x/STATE', Buffer.from('{"POWER":"ON"}')); // starts the timer
      vi.advanceTimersByTime(25 * HOUR);
      expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1);
    });

    test('time without the broker does not count', () => {
      start({ cleanup: 24 });
      discover('switch', outlet);
      mqtt.emit('tele/x/STATE', 'tele/x/STATE', Buffer.from('{"POWER":"ON"}')); // starts the timer
      const connectedFor = vi.spyOn(mqtt, 'connectedFor').mockReturnValue(0);
      vi.advanceTimersByTime(25 * HOUR);
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
      connectedFor.mockReturnValue(23 * HOUR); // back since the 25th hour
      vi.advanceTimersByTime(23 * HOUR);
      connectedFor.mockReturnValue(24 * HOUR);
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2 * HOUR);
      expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1);
    });
  });

  describe('commands', () => {
    const cases: [string, any, string, any][] = [
      ['switch', outlet, 'On', true], ['garageDoor', garage, 'Target Door State', 0], ['light', light, 'On', true],
      ['light', light, 'Brightness', 50], ['light', light, 'Hue', 120], ['fan', fan, 'On', true],
    ];

    test.each(cases)('%s %o %s fails without the broker and works with it', async (type, config, name, value) => {
      start({ cleanup: 0 });
      discover(type, config);
      if (type === 'garageDoor') {
        characteristic(config.uniq_id, name).updateValue(1);
      }
      const connected = vi.spyOn(mqtt, 'isConnected').mockReturnValue(false);
      expect(await set(config.uniq_id, name, value)).toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      expect(mqtt.sendMessage).not.toHaveBeenCalled();
      connected.mockReturnValue(true);
      expect(await set(config.uniq_id, name, value)).toBe('ok');
      expect(mqtt.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('fails while the device itself is offline', async () => {
      start({ cleanup: 0 });
      discover('switch', outlet);
      mqtt.emit('tele/x/LWT', 'tele/x/LWT', Buffer.from('Offline'));
      expect(await set(outlet.uniq_id, 'On', true)).toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      mqtt.emit('tele/x/LWT', 'tele/x/LWT', Buffer.from('Online'));
      expect(await set(outlet.uniq_id, 'On', true)).toBe('ok');
    });
  });

  test('a restored accessory refuses commands until it is discovered', async () => {
    start({ cleanup: 0 });
    const accessory = new api.platformAccessory('Lamp', api.hap.uuid.generate('x'));
    accessory.context.device = { [outlet.uniq_id]: outlet };
    const on = accessory.addService(api.hap.Service.Outlet, 'Lamp', outlet.uniq_id).getCharacteristic('On');
    platform.configureAccessory(accessory);
    await expect(on.handleSetRequest(true)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    discover('switch', outlet);
    expect(platform.services[outlet.uniq_id].accessory).toBe(accessory);
    await expect(characteristic(outlet.uniq_id, 'On').handleSetRequest(true)).resolves.not.toThrow();
    expect(mqtt.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('a long broker outage shows No Response, a short one does not', () => {
    start({ cleanup: 0 });
    const { avty_t: _, ...withoutAvailability } = outlet;
    discover('switch', withoutAvailability);
    const on = characteristic(outlet.uniq_id, 'On');
    mqtt.emit('Disconnected');
    vi.advanceTimersByTime(60 * 1000);
    mqtt.emit('Connected');
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(on.statusCode).toBe(0);
    mqtt.emit('Disconnected');
    vi.advanceTimersByTime(3 * 60 * 1000);
    expect(on.statusCode).not.toBe(0);
    mqtt.emit('Connected');
    expect(on.statusCode).toBe(0);
  });

  test('an incomplete discovery message does not stop Homebridge', () => {
    start({ cleanup: 0 });
    const { uniq_id: _u, ...noId } = outlet;
    const { stat_t: _s, ...noState } = garage;
    expect(() => discover('switch', noId)).not.toThrow();
    expect(() => discover('garageDoor', noState)).not.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(2);
    vi.spyOn(platform, 'processDiscoveredMessage').mockImplementation(() => {
      throw new Error('unexpected');
    });
    expect(() => discover('switch', outlet)).not.toThrow();
    expect(log.error).toHaveBeenCalled();
  });
});

test('a command given while the broker is away is refused, and not sent when it is back', async () => {
  const { Mqtt } = await vi.importActual<any>('./lib/Mqtt.js');
  const packets = createRequire(createRequire(import.meta.url).resolve('mqtt'))('mqtt-packet');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const published: string[] = [];
  const broker = net.createServer((socket) => {
    const parser = packets.parser();
    parser.on('packet', (packet: any) => {
      if (packet.cmd === 'connect') {
        socket.write(packets.generate({ cmd: 'connack', returnCode: 0, sessionPresent: false }));
      } else if (packet.cmd === 'publish') {
        published.push(packet.topic);
      }
    });
    socket.on('data', data => parser.parse(data));
    socket.on('error', () => undefined);
  });
  const listen = (port: number) => new Promise<number>(resolve => broker.listen(port, '127.0.0.1', () => resolve((broker.address() as net.AddressInfo).port)));
  const port = await listen(0);
  await new Promise(resolve => broker.close(resolve));

  const mqttHost = new Mqtt({ mqttHost: `127.0.0.1:${port}` });
  try {
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(() => mqttHost.sendMessage('cmnd/garage/POWER', 'ON')).toThrow('Not connected');
    expect(mqttHost.connectedFor()).toBe(0);
    const connected = new Promise(resolve => mqttHost.on('Connected', resolve));
    await listen(port);
    await connected;
    mqttHost.sendMessage('cmnd/lamp/POWER', 'ON');
    await vi.waitFor(() => expect(published).toContain('cmnd/lamp/POWER'));
    expect(published).not.toContain('cmnd/garage/POWER');
  } finally {
    mqttHost.connection.end(true);
    broker.close();
  }
}, 15000);
