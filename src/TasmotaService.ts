import createDebug from 'debug';
import {
  Characteristic,
  CharacteristicSetCallback,
  CharacteristicValue,
  Nullable,
  PlatformAccessory,
  Service,
} from 'homebridge';
import os from 'node:os';
import nunjucks from 'nunjucks';
import { tasmotaPlatform } from './tasmotaPlatform.js';

const debug = createDebug('Tasmota:Service');

// Initialize nunjucks global config once at module level
nunjucks.installJinjaCompat();
nunjucks.configure({ autoescape: true });

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */

interface Subscription {
  event: string

  callback: any
}

export class TasmotaService {
  public service?: Service;
  protected characteristic?: Characteristic;
  protected device_class: string;
  public statusSubscribe?: Subscription;
  public availabilitySubscribe?: Subscription;
  public fakegato: string;
  public nunjucksEnvironment;
  protected uuid: string;
  // False after the device's last will said it is gone
  protected available = true;

  constructor(
    public readonly platform: tasmotaPlatform,
    public readonly accessory: PlatformAccessory,
    protected readonly uniq_id: string,
  ) {
    this.fakegato = '';
    this.uuid = this.platform.api.hap.uuid.generate(this.accessory.context.device[this.uniq_id].uniq_id);
    this.device_class = accessory.context.device[this.uniq_id].dev_cla;

    this.nunjucksEnvironment = new nunjucks.Environment();

    // Home Assistant device template filters

    this.nunjucksEnvironment.addFilter('is_defined', (val, cb) => {
      if (val || val === 0) {
        cb(null, val);
      } else {
        cb(new Error('missing key'), val);
      }
    }, true);

    this.nunjucksEnvironment.addGlobal('float', (val: string) => Number.parseFloat(val));
  }

  enableFakegato() {
    // Enable historical logging

    if (this.platform.config.history && !this.accessory.context.fakegatoService?.addEntry) {
      const hostname = os.hostname().split('.')[0];
      this.accessory.context.fakegatoService = new this.platform.FakeGatoHistoryService('custom', this.accessory, {
        storage: 'fs',
        minutes: this.platform.config.historyInterval ?? 10,
        log: this.platform.log,
        filename: `${hostname}_${this.uniq_id}_persist.json`,
      });
      this.platform.log.debug('Creating fakegato service for %s %s', this.accessory.context.device[this.uniq_id].stat_t,
        this.accessory.context.device[this.uniq_id].name, this.accessory.context.device[this.uniq_id].uniq_id);
    } else {
      debug('fakegatoService exists', this.accessory.context.device[this.uniq_id].name);
    }
  }

  enableStatus() {
    this.refresh();
    if (this.characteristic) {
      if (this.accessory.context.device[this.uniq_id].stat_t) {
        this.platform.log.debug('Creating statusUpdate listener for %s %s', this.accessory.context.device[this.uniq_id].stat_t,
          this.accessory.context.device[this.uniq_id].name);
        this.statusSubscribe = { event: this.accessory.context.device[this.uniq_id].stat_t, callback: this.statusUpdate.bind(this) };
        // Register the stored callback so removing this service removes only its own listener
        this.platform.mqttHost.on(this.statusSubscribe.event, this.statusSubscribe.callback);
        this.platform.mqttHost.statusSubscribe(this.accessory.context.device[this.uniq_id].stat_t);
      }
      if (this.accessory.context.device[this.uniq_id].avty_t) {
        this.availabilitySubscribe = { event: this.accessory.context.device[this.uniq_id].avty_t, callback: this.availabilityUpdate.bind(this) };
        this.platform.mqttHost.on(this.availabilitySubscribe.event, this.availabilitySubscribe.callback);
        this.platform.mqttHost.availabilitySubscribe(this.accessory.context.device[this.uniq_id].avty_t);
      } else {
        this.platform.log.warn('Warning: Availability not supported for: %s', this.accessory.context.device[this.uniq_id].name);
      }
    }
  }

  /**
   * Called when the service is removed. Subclasses with timers override this and call super.
   */

  cleanup() {
    // Subscriptions are removed by the platform
  }

  deviceClassToHKCharacteristic(device_class: string) {
    switch (device_class) {
      case '-dt24-amp':
      case '_energy_current': // Amps
        return (this.platform.CustomCharacteristics.ElectricCurrent);
      case '_energy_voltage': // Voltage
      case '-dt24-volt': // dt24
        return (this.platform.CustomCharacteristics.Voltage);
      case '_energy_power': // Watts
      case '-dt24-watt': // dt24
        return (this.platform.CustomCharacteristics.CurrentConsumption);
      case '_energy_total': // Total Kilowatts
      case '-dt24-watt-hour':
        return (this.platform.CustomCharacteristics.TotalConsumption);
    }
  }

  refresh() {
    // Get current status for accessory/service on startup
    // Wild cards in topic break this

    if (this.accessory.context.device[this.uniq_id].stat_t && !this.accessory.context.device[this.uniq_id].stat_t.match(/[+#]/)) {
      const statTopic: string = this.accessory.context.device[this.uniq_id].stat_t;
      // teleperiod is sent once per device from tasmotaPlatform after the _status message is processed
      debug('refresh: statTopic %s', statTopic);
    }
  }

  statusUpdate(topic: string, message: Buffer) {
    debug('statusUpdate for "%s" on topic "%s" ->', this.service?.displayName, topic, message.toString());

    this.accessory.context.timeout = this.platform.autoCleanup(this.accessory);

    try {
      let value = this.parseValue(this.accessory.context.device[this.uniq_id].val_tpl, message.toString());

      if (this.isMissing(value, topic)) {
        return;
      }

      // Sensor value tweaks or adjustments needed for homekit

      switch (this.device_class) {
        case 'temperature':
          if (this.accessory.context.device[this.uniq_id].unit_of_meas.toUpperCase() === 'F') {
            value = String(Math.round((Number(value) - 32) * 5 / 9 * 10) / 10);
          }
          break;
        case 'illuminance':
          // normalize LX in the range homebridge expects
          value = String(Number(value) < 0.0001 ? 0.0001 : (Number(value) > 100000 ? 100000 : value));
          break;
        case 'co2':
          if (Number(value) > 1200) {
            this.service?.setCharacteristic(this.platform.Characteristic.CarbonDioxideDetected,
              this.platform.Characteristic.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL);
          } else {
            this.service?.setCharacteristic(this.platform.Characteristic.CarbonDioxideDetected,
              this.platform.Characteristic.CarbonDioxideDetected.CO2_LEVELS_NORMAL);
          }
          break;
      }


      if (this.characteristic?.value !== value && this.delta(String(this.characteristic?.value), String(value))) {
        this.platform.log.info('Updating \'%s:%s\' to %s', this.service?.displayName, this.characteristic?.displayName ?? '', value);
      } else {
        this.platform.log.debug('Updating \'%s:%s\' to %s', this.service?.displayName, this.characteristic?.displayName ?? '', value);
      }


      this.characteristic?.updateValue(value);
    } catch (err: unknown) {
      this.platform.log.error('ERROR: Message Parse Error', topic, message.toString());
      this.platform.log.debug(String((err && (err as Error).message ? (err as Error).message : err)));
    }
  }

  /**
   * Handle "LWT" Last Will and Testament messages from Tasmota
   * These are sent when the device is no longer available from the MQTT server.
   */

  availabilityUpdate(topic: string, message: Buffer) {
    // Only log once per physical device — every service subscribes to the same avty_t topic
    // so we suppress duplicates by only logging from the first registered service for this accessory.
    const deviceKeys = Object.keys(this.accessory.context.device ?? {});
    if (deviceKeys[0] === this.uniq_id) {
      this.platform.log.info('Marking accessory \'%s\' to %s', this.accessory.displayName, message.toString());
    }

    this.available = message.toString() !== this.accessory.context.device[this.uniq_id].pl_not_avail;

    if (!this.available) {
      const availability: Nullable<CharacteristicValue> | Error = new Error(`${this.accessory.displayName} ${message.toString()}`);
      this.characteristic?.updateValue(availability);
    } else {
      // debug("availabilityUpdate", this.characteristic);
      this.characteristic?.updateValue(this.characteristic?.value);
    }
  }

  /**
   * Run a HomeKit SET, and tell HomeKit when the command could not be sent. Without that, the Home app shows
   * the new state although nothing happened.
   */

  protected runSet(callback: CharacteristicSetCallback, command: () => void) {
    try {
      this.checkReachable();
      command();
    } catch (err: unknown) {
      this.setFailed(callback, err);
      return;
    }
    callback(null);
  }

  protected checkReachable() {
    if (!this.available) {
      throw new Error('the device is offline');
    }
    if (!this.platform.mqttHost.isConnected()) {
      throw new Error('not connected to the MQTT broker');
    }
  }

  protected setFailed(callback: CharacteristicSetCallback, err: unknown) {
    this.platform.log.error('Command for \'%s\' failed: %s', this.service?.displayName ?? this.accessory.displayName,
      err instanceof Error ? err.message : String(err));
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    callback(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
  }

  /**
   * The broker has been away for a while, so the last known state may no longer be true: show "No Response"
   */

  brokerLost() {
    this.characteristic?.updateValue(new Error('Not connected to the MQTT broker'));
  }

  /**
   * The broker is back. Devices with an availability topic report there; the others go back to their last state
   */

  brokerBack() {
    if (!this.availabilitySubscribe && this.characteristic) {
      this.characteristic.updateValue(this.characteristic.value);
    }
  }

  // Utility functions for status update

  delta(value1: Nullable<CharacteristicValue> | undefined, value2: Nullable<CharacteristicValue> | undefined) {
    // debug("delta", (parseInt(value1) !== parseInt(value2)));
    return (Number.parseInt(String(value1)) !== Number.parseInt(String(value2)));
  }

  /**
   * True when a message didn't include the value, so the last known state should be kept.
   * parseValue returns an empty string when the key is absent or null, or the message can't be parsed.
   */

  protected isMissing(value: unknown, topic: string): boolean {
    if (value === undefined || value === null || String(value).trim() === '') {
      this.platform.log.debug('No value for \'%s\' in message on \'%s\', keeping the last state', this.service?.displayName, topic);
      return true;
    }
    return false;
  }

  parseValue(valueTemplate: string, value: string): string {
    try {
      if (valueTemplate) {
        // debug('nunjucksEnvironment', this, this.nunjucksEnvironment);
        const template = nunjucks.compile(valueTemplate, this.nunjucksEnvironment);
        // debug('nunjucksEnvironment', template, this.nunjucksEnvironment, value);
        const result: string = template.render({ value_json: JSON.parse(value) });
        // debug('nunjucksEnvironment-result', valueTemplate, value, result);
        if (result) {
          return result;
        } else {
          return '';
        }
      } else {
        return value;
      }
    } catch (err: unknown) {
      //      this.platform.log.error('ERROR: Template Parsing error', err.message);
      //      debug('ERROR: Template Parsing error', valueTemplate, value);
      //      return (err);
    }
    return '';
  }
}



export function isTrue(value: string | boolean | number): boolean {
  if (typeof (value) === 'string') {
    value = value.trim().toLowerCase();
  }
  switch (value) {
    case true:
    case 'true':
    case 1:
    case '1':
    case 'on':
    case 'yes':
      return true;
    default:
      return false;
  }
}
