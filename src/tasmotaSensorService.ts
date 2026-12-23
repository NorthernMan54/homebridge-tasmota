import createDebug from 'debug';
import { PlatformAccessory } from 'homebridge';
import os from 'node:os';
import { TasmotaService } from './TasmotaService.js';
import { tasmotaPlatform } from './tasmotaPlatform.js';

const debug = createDebug('Tasmota:sensor');

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */

export class tasmotaSensorService extends TasmotaService {
  constructor(
    public readonly platform: tasmotaPlatform,
    public readonly accessory: PlatformAccessory,
    protected readonly uniq_id: string,
    protected readonly outletInUse: boolean = false,
  ) {
    super(platform, accessory, uniq_id);

    const deviceConfig = accessory.context.device[this.uniq_id];

    if (!deviceConfig.dev_cla) {
      deviceConfig.dev_cla = this.findDeviceClass(deviceConfig.unit_of_meas, deviceConfig.ic);
      // The base class read the class before it was inferred
      this.device_class = deviceConfig.dev_cla;
    }

    switch (deviceConfig.dev_cla) {
      case 'temperature':
        this.platform.log.debug('Creating %s sensor %s', deviceConfig.dev_cla, deviceConfig.name);

        this.service = this.setupService(this.platform.Service.TemperatureSensor, deviceConfig);

        // Burr winter is coming
        this.service?.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
          .setProps({
            minValue: -100,
            maxValue: 100,
          });

        if (this.platform.config.history) {
          this.fakegato = 'custom';
        }
        this.characteristic = this.service?.getCharacteristic(this.platform.Characteristic.CurrentTemperature);

        break;
      case 'humidity':
        this.platform.log.debug('Creating %s sensor %s', deviceConfig.dev_cla, deviceConfig.name);

        this.service = this.setupService(this.platform.Service.HumiditySensor, deviceConfig);
        this.characteristic = this.service?.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity);

        break;
      case 'pressure':
        this.platform.log.debug('Creating "%s" sensor %s', deviceConfig.dev_cla, deviceConfig.name, this.uuid);
        this.service = this.setupService(this.platform.CustomServices.AirPressureSensor, deviceConfig);
        this.characteristic = this.service?.getCharacteristic(this.platform.CustomCharacteristics.AirPressure);
        break;
      case 'illuminance':
        this.platform.log.debug('Creating %s sensor %s', deviceConfig.dev_cla, deviceConfig.name);

        this.service = this.setupService(this.platform.Service.LightSensor, deviceConfig);
        this.characteristic = this.service?.getCharacteristic(this.platform.Characteristic.CurrentAmbientLightLevel);

        break;
      case 'co2':
        this.platform.log.debug('Creating %s sensor %s', deviceConfig.dev_cla, deviceConfig.name);

        this.service = this.setupService(this.platform.Service.CarbonDioxideSensor, deviceConfig);
        this.characteristic = this.service?.getCharacteristic(this.platform.Characteristic.CarbonDioxideLevel);

        break;
      case 'pm25':
        this.platform.log.debug('Creating %s sensor %s', deviceConfig.dev_cla, deviceConfig.name);

        this.service = this.setupService(this.platform.Service.AirQualitySensor, deviceConfig);
        this.characteristic = this.service?.getCharacteristic(this.platform.Characteristic.AirParticulateDensity);
        this.service?.setCharacteristic(this.platform.Characteristic.AirParticulateSize, this.platform.Characteristic.AirParticulateSize._2_5_M);

        break;
      case 'power': {
        const suffix = this.uniq_id.replace(accessory.context.identifier, '').toLowerCase();
        switch (suffix) {
          case '_energy_power': // Watts
          case '-dt24-watt': // dt24
            if (this.platform.config.history) {
              this.fakegato = 'custom';
            }
            this.service = this.accessory.getService(this.platform.Service.Outlet)
              || this.accessory.addService(this.platform.Service.Outlet);

            this.characteristic = this.service?.getCharacteristic(this.deviceClassToHKCharacteristic(suffix));

            this.outletInUse = true;
            if (!this.service.getCharacteristic(this.platform.Characteristic.OutletInUse)) {
              this.service?.addCharacteristic(this.platform.Characteristic.OutletInUse);
            }
            if (!this.service?.getCharacteristic(this.platform.Characteristic.ConfiguredName)) {
              this.service?.setCharacteristic(this.platform.Characteristic.ConfiguredName, accessory.context.device[this.uniq_id].name);
              // this.characteristic = this.service?.getCharacteristic(this.platform.CustomTypes.ResetTotal);
            }
            break;
          case '_energy_voltage': // Voltage
          case '_energy_current': // Amps
          case '_energy_total': // Total Kilowatts
          case '-dt24-volt': // dt24
          case '-dt24-amp':
          case '-dt24-watt-hour':
            this.service = this.accessory.getService(this.platform.Service.Outlet)
              || this.accessory.addService(this.platform.Service.Outlet, deviceConfig.name, this.uuid);

            this.characteristic
              = this.service?.getCharacteristic(this.deviceClassToHKCharacteristic(this.uniq_id.replace(accessory.context.identifier, '').toLowerCase()));
            if (!this.service?.getCharacteristic(this.platform.Characteristic.ConfiguredName)) {
              this.service?.setCharacteristic(this.platform.Characteristic.ConfiguredName, accessory.context.device[this.uniq_id].name);
            }
            break;
          default:
            this.platform.log.warn('Warning: Unhandled Tasmota power sensor type', suffix);
        }
        break;
      }
      case undefined:
        // This is this Device status object
        // _status is a Tasmota device, and rssi is an OpenMQTTGateway
        if (this.uniq_id.replace(accessory.context.identifier, '').toLowerCase() === '_status'
          || this.uniq_id.replace(accessory.context.identifier, '').toLowerCase() === 'rssi') {
          const hostname = os.hostname().replace(/[^-\w ]/g, '');
          this.platform.log.debug('Setting accessory information', deviceConfig.name);
          if (deviceConfig.dev.mf && deviceConfig.dev.mdl && deviceConfig.dev.sw) {
            this.accessory.getService(this.platform.Service.AccessoryInformation)!
              .setCharacteristic(this.platform.Characteristic.Name, accessory.context.device[this.uniq_id].dev.name)
              .setCharacteristic(this.platform.Characteristic.Manufacturer, (accessory.context.device[this.uniq_id].dev.mf
                ?? 'undefined').replace(/[^-\w ]/g, ''))
              .setCharacteristic(this.platform.Characteristic.Model, (accessory.context.device[this.uniq_id].dev.mdl
                ?? 'undefined').replace(/[^-\w ]/g, ''))
              .setCharacteristic(this.platform.Characteristic.FirmwareRevision, (accessory.context.device[this.uniq_id].dev.sw
                ?? 'undefined').replace(/[^-\w. ]/g, ''))
              .setCharacteristic(this.platform.Characteristic.SerialNumber, `${accessory.context.device[this.uniq_id].dev.ids[0]
              }-${hostname}`); // A unique fakegato ID
          }
        } else {
          this.platform.log.warn('Warning: missing dev_cla', deviceConfig.name);
        }
        break;
      default:
        this.platform.log.warn('Warning: Unhandled Tasmota sensor type', deviceConfig.dev_cla);
    }

    // Enable historical logging

    this.enableFakegato();

    this.enableStatus();
  }

  private setupService(serviceType: any, deviceConfig: any) {
    const service = this.accessory.getService(this.uuid)
      || this.accessory.addService(serviceType, deviceConfig.name, this.uuid);
    service?.setCharacteristic(this.platform.Characteristic.ConfiguredName, deviceConfig.name);
    if (!service?.displayName) {
      service?.setCharacteristic(this.platform.Characteristic.Name, deviceConfig.name);
    }
    return service;
  }

  // Override base statusUpdate

  statusUpdate(topic: string, message: Buffer) {
    debug('statusUpdate for "%s" on topic "%s" ->', this.service?.displayName, topic, message.toString());

    this.accessory.context.timeout = this.platform.autoCleanup(this.accessory);

    try {
      const reading = this.parseValue(this.accessory.context.device[this.uniq_id].val_tpl, message.toString());
      const value: number = Number(reading);

      if (this.isMissing(reading, topic) || Number.isNaN(value)) {
        return;
      }

      // Sensor value tweaks or adjustments needed for homekit

      let adjustedValue: number = value;
      switch (this.device_class) {
        case 'temperature':
          // A missing unit means °C
          if (/F$/i.test(String(this.accessory.context.device[this.uniq_id].unit_of_meas ?? '').trim())) {
            adjustedValue = Math.round((value - 32) * 5 / 9 * 10) / 10;
          } else {
            adjustedValue = Math.round(value * 10) / 10;
          }
          break;
        case 'illuminance':
          // normalize LX in the range homebridge expects
          adjustedValue = (value < 0.0001 ? 0.0001 : (value > 100000 ? 100000 : value));
          break;
        case 'pm25': {
          const unit = String(this.accessory.context.device[this.uniq_id].unit_of_meas ?? '').trim();
          if (unit === '' || /^(µ|μ|u)g\/m(³|3)$/i.test(unit)) {
            this.service?.updateCharacteristic(this.platform.Characteristic.AirQuality, this.pm25ToAirQuality(value));
          }
          break;
        }
        case 'co2':
          if (value > 1200) {
            this.service?.setCharacteristic(this.platform.Characteristic.CarbonDioxideDetected,
              this.platform.Characteristic.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL);
          } else {
            this.service?.setCharacteristic(this.platform.Characteristic.CarbonDioxideDetected,
              this.platform.Characteristic.CarbonDioxideDetected.CO2_LEVELS_NORMAL);
          }
          break;
      }

      if (this.characteristic?.value !== adjustedValue && this.delta(this.characteristic?.value, adjustedValue)) {
        this.platform.log.info('Updating \'%s:%s\' to %s', this.service?.displayName, this.characteristic?.displayName ?? '', adjustedValue);
      } else {
        this.platform.log.debug('Updating \'%s:%s\' to %s', this.service?.displayName, this.characteristic?.displayName ?? '', adjustedValue);
      }

      if (this.outletInUse && this.service?.getCharacteristic(this.platform.Characteristic.OutletInUse)) {
        this.service?.setCharacteristic(this.platform.Characteristic.OutletInUse, adjustedValue > 0);
      }

      this.characteristic?.updateValue(adjustedValue);

      // debug('fakegato', this.platform.config.history, this.fakegato, this.device_class);
      if (this.platform.config.history && this.fakegato) {
        setTimeout((that) => {
          // slightly delay updates for multi characteristic devices to ensure the latest data is shared
          switch (that.device_class) {
            case 'temperature':
              debug('Updating fakegato \'%s:%s\'', that.service?.displayName, that.characteristic?.displayName, {
                temp: adjustedValue,
                pressure: that.accessory.getService(this.platform.CustomServices.AirPressureSensor)
                  ?.getCharacteristic(this.platform.CustomCharacteristics.AirPressure)
                  .value ?? 0,
                humidity: that.accessory.getService(that.platform.Service.HumiditySensor)
                  ?.getCharacteristic(that.platform.Characteristic.CurrentRelativeHumidity)
                  .value ?? 0,
              });

              that.accessory.context.fakegatoService.appendData({
                temp: adjustedValue,
                pressure: that.accessory.getService(this.platform.CustomServices.AirPressureSensor)
                  ?.getCharacteristic(this.platform.CustomCharacteristics.AirPressure)
                  .value ?? 0,
                humidity: that.accessory.getService(that.platform.Service.HumiditySensor)
                  ?.getCharacteristic(that.platform.Characteristic.CurrentRelativeHumidity)
                  .value ?? 0,
              });
              break;
            case 'power':
              debug('Updating fakegato \'%s:%s\'', that.characteristic?.displayName, that.service?.displayName, {
                power: +adjustedValue,
              });
              that.accessory.context.fakegatoService.appendData({
                power: +adjustedValue,
              });
              break;
            case undefined:
              break;
            default:
              that.platform.log.warn('Unknown fakegato type', that.device_class);
          }
        }, 1000, this);
      }
    } catch (err: unknown) {
      this.platform.log.error('ERROR: Message Parse Error', topic, message.toString());
      this.platform.log.debug(String((err && (err as Error).message ? (err as Error).message : err)));
    }
  }

  /**
   * Map PM2.5 in ug/m3 to HomeKit AirQuality using the US EPA AQI breakpoints:
   * up to 12.0 Excellent, 12.1-35.4 Good, 35.5-55.4 Fair, 55.5-150.4 Inferior, above Poor.
   */
  pm25ToAirQuality(pm25: number): number {
    const AirQuality = this.platform.Characteristic.AirQuality;
    if (pm25 <= 12) {
      return AirQuality.EXCELLENT;
    } else if (pm25 <= 35.4) {
      return AirQuality.GOOD;
    } else if (pm25 <= 55.4) {
      return AirQuality.FAIR;
    } else if (pm25 <= 150.4) {
      return AirQuality.INFERIOR;
    }
    return AirQuality.POOR;
  }

  findDeviceClass(unit_of_meas: string, icon: string): string | undefined {
    // Used by ESPHome devices to create appropriate device
    // ICON check is for the default Tasmota device using RSSI as a %
    switch (unit_of_meas) {
      case '%':
        switch (icon) {
          case 'mdi:gauge':
            return 'humidity';
          default:
            return undefined;
        }
      case 'V':
      case 'A':
        return 'power';
      case '°F':
      case '°C':
        return 'temperature';
      case 'hPa':
        return 'pressure';
      default:
        return undefined;
    }
  }
}

/*

ZMAi-90 Power Meter Tasmota Config

ZMAi-90 with PCB version 2011 F20439

2) Set module as Tuya MCU (54)

3) run:
a)Backlog TuyaMCU 32,17; TuyaMCU 31,19; TuyaMCU 33,20; SetOption59 1

Rule1 on System#Boot do RuleTimer1 5 endon on Rules#Timer=1 do backlog SerialSend5 55aa0001000000; RuleTimer1 5 endon
rule1 1
rule2 on Energy#Power != %var1% do backlog var1 %value%; teleperiod 300 endon
rule2 1

Not needed
SetOption66 1 - Send TUYA Messages over MQTT

Status update message - BME280

{"Time":"2020-08-28T17:39:01",
"BME280":{"Temperature":21.2,"Humidity":64.5,"Pressure":991.4}
,"PressureUnit":"hPa","TempUnit":"C"}

*/

/*

{
  name: 'Scanner status',
  stat_t: 'tele/tasmota_00705C/HASS_STATE',
  avty_t: 'tele/tasmota_00705C/LWT',
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  json_attr_t: 'tele/tasmota_00705C/HASS_STATE',
  unit_of_meas: '%',
  val_tpl: "{{value_json['RSSI']}}",
  ic: 'mdi:information-outline',
  uniq_id: '00705C_status',
  dev: {
    ids: [ '00705C' ],
    name: 'Scanner',
    mdl: 'WiOn',
    sw: '8.4.0(tasmota)',
    mf: 'Tasmota'
  },
  tasmotaType: 'sensor'
}

*/

/*

Tasmota Model - Generic (18) - MCUIOT Device
BME280 connected to:

D5 - GPIO14 - SCL,
D6 - GPIO12 -> SDA,
D4 - GPIO2 -> LedLink

{
  name: 'Sensor BME280 Temperature',
  stat_t: '~SENSOR',
  avty_t: '~LWT',
  frc_upd: true,
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  uniq_id: 'DC4492_BME280_Temperature',
  device: { identifiers: [ 'DC4492' ], connections: [ [Array] ] },
  '~': 'sonoff_DC4492/tele/',
  unit_of_meas: '°C',
  val_tpl: "{{value_json['BME280'].Temperature}}",
  dev_cla: 'temperature',
  tasmotaType: 'sensor'
}

{
  name: 'Sensor BME280 Humidity',
  stat_t: '~SENSOR',
  avty_t: '~LWT',
  frc_upd: true,
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  uniq_id: 'DC4492_BME280_Humidity',
  device: { identifiers: [ 'DC4492' ], connections: [ [Array] ] },
  '~': 'sonoff_DC4492/tele/',
  unit_of_meas: '%',
  val_tpl: "{{value_json['BME280'].Humidity}}",
  dev_cla: 'humidity',
  tasmotaType: 'sensor'
}

{
  name: 'Sensor BME280 Pressure',
  stat_t: '~SENSOR',
  avty_t: '~LWT',
  frc_upd: true,
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  uniq_id: 'DC4492_BME280_Pressure',
  device: { identifiers: [ 'DC4492' ], connections: [ [Array] ] },
  '~': 'sonoff_DC4492/tele/',
  unit_of_meas: 'hPa',
  val_tpl: "{{value_json['BME280'].Pressure}}",
  dev_cla: 'pressure',
  tasmotaType: 'sensor'
}

{
  name: 'Sensor status',
  stat_t: '~HASS_STATE',
  avty_t: '~LWT',
  frc_upd: true,
  pl_avail: 'Online',
  pl_not_avail: 'Offline',
  json_attributes_topic: '~HASS_STATE',
  unit_of_meas: ' ',
  val_tpl: "{{value_json['RSSI']}}",
  ic: 'mdi:information-outline',
  uniq_id: 'DC4492_status',
  device: {
    identifiers: [ 'DC4492' ],
    connections: [ [Array] ],
    name: 'Sensor',
    model: 'Generic',
    sw_version: '8.1.0(sensors)',
    manufacturer: 'Tasmota'
  },
  '~': 'sonoff_DC4492/tele/',
  tasmotaType: 'sensor'
}

*/
