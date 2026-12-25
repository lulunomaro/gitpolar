/*
 * standrobot串口 — gitpolar 前端集成适配版（修改日期：2026-12-04）
 * 基于 Polarbear_SerialWeb (https://github.com/zici233/Polarbear_SerialWeb) 与 Conductance-lab / SerialWeb 修改，遵循 GNU AGPL v3.0 许可发布。
 * StandardRobot++ 串口帧与调试协议参考 Serial_Port_Assistant (MIT)。完整对应源码可通过页面菜单「下载单文件离线版」(/serial/offline.html) 获取。
 */

import { createChartsController } from './modules/charts.js';
import { createMcpBridge } from './modules/mcp-bridge.js';
import { createOnlineBootstrap } from './modules/online-bootstrap.js';
import { createRxPipeline } from './modules/rx-pipeline.js';
import { createSendAutomationController } from './modules/send-automation.js';
import { createSerialContext } from './modules/state.js';
import { createStorageIoController } from './modules/storage-io.js';
import { createUiController } from './modules/ui-controller.js';
import { createWebSerialController } from './modules/web-serial.js';

export const USB_COM_VENDOR_IDS = [
  0x0483, // STMicroelectronics (DJI C板 STM32F407 / 达妙 DM板 STM32H723 / ST-LINK VCP)
  0x1A86, // WCH 沁恒 (CH340 / CH341 / CH342 / CH343 / CH344 / CH347 / CH9102 / CH32V)
  0x4348, // WinChipHead 沁恒旧版 CH340/CH341
  0x10C4, // Silicon Labs (CP2102 / CP2104 / CP2105 / CP2108 / CP2102N)
  0x0403, // FTDI (FT232R / FT232H / FT2232 / FT4232 / FT231X)
  0x303A, // Espressif (ESP32-S2/S3/C3/C6/H2/P4 USB Serial & Horco CMSIS-DAP v2)
  0x067B, // Prolific (PL2303 / PL2303HX / PL2303TA / PL2303GC)
  0x0D28, // ARM / DAPLink / CMSIS-DAP Virtual COM Port
  0xC251, // Keil / ARM CMSIS-DAP / ULINK CDC
  0x1366, // SEGGER J-Link CDC UART
  0x28E9, // GigaDevice 兆易创新 GD32 USB CDC & GD-Link
  0x2E3C, // Artery 雅特力 AT32 USB CDC & AT-Link
  0x34B7, // MindMotion 灵动微 / Geeklink CMSIS-DAP
  0x2F81, // HPMicro 先楫半导体 USB CDC
  0x2E8A, // Raspberry Pi RP2040 / RP2350 CDC & Debugprobe
  0x2341, 0x2A03, // Arduino
  0x239A, // Adafruit
  0x1B4F, // SparkFun
  0x16C0, // PJRC Teensy / VOTI USB CDC
  0x04D8, 0x03EB, // Microchip / Atmel MCP2200 / MCP2221 / SAM / EDBG
  0x1FC9, 0x15A2, // NXP / Freescale MCU-Link / LPC-Link2 / i.MX RT CDC
  0x0451, 0x1CBE, // Texas Instruments XDS110 / MSP430 / Tiva CDC
  0x04B4, 0x058B, // Cypress / Infineon KitProg3 / USB-Serial
  0x1915, // Nordic nRF USB CDC
  0x04E2, // MaxLinear / Exar XR21B1411 / XR21V1410
  0x0557, // ATEN UC232A
  0x9710, // MosChip USB-Serial
  0x04D9, // Holtek USB-UART
  0x1D50, // OpenMoko / Black Magic Probe / CANable CDC
  0x0525, 0x1D6B, // Linux USB Gadget Serial (Jetson / RK3588 / RDK / OrangePi)
  0x1209, // pid.codes open-source USB CDC
];

export const USB_COM_PORT_FILTERS = USB_COM_VENDOR_IDS.map((usbVendorId) => ({ usbVendorId }));

export const IS_OFFLINE_BUILD = typeof __SERIAL_OFFLINE_BUILD__ !== 'undefined' && __SERIAL_OFFLINE_BUILD__;

export function bootstrapSerialWorkbench() {
  const ctx = createSerialContext({ usbComPortFilters: USB_COM_PORT_FILTERS });

  ctx.rx = createRxPipeline(ctx);
  ctx.serial = createWebSerialController(ctx);
  ctx.charts = createChartsController(ctx);
  ctx.send = createSendAutomationController(ctx);
  ctx.storage = createStorageIoController(ctx);
  ctx.ui = createUiController(ctx);

  if (!(typeof __SERIAL_OFFLINE_BUILD__ !== 'undefined' && __SERIAL_OFFLINE_BUILD__)) {
    ctx.mcp = createMcpBridge(ctx);
    ctx.online = createOnlineBootstrap(ctx);
  }

  ctx.scope.on(ctx.win, 'beforeunload', () => {
    if (!(typeof __SERIAL_OFFLINE_BUILD__ !== 'undefined' && __SERIAL_OFFLINE_BUILD__)) {
      ctx.mcp?.closeOnUnload();
    }
    ctx.storage.persistLocalPrefsNow();
    ctx.send.stopAutoSendTimer();
    if (ctx.state.serial.connected) {
      ctx.serial.disconnectSerial('manual');
    }
    ctx.scope.dispose();
  });

  ctx.ui.initializeDefaults();
  ctx.ui.attachEventListeners();

  if (!(typeof __SERIAL_OFFLINE_BUILD__ !== 'undefined' && __SERIAL_OFFLINE_BUILD__)) {
    ctx.online.init();
  } else {
    ctx.serial.tryInitialSerialConnectPrompt();
  }

  return ctx;
}

if (typeof document !== 'undefined' && document.getElementById('serialweb-root')) {
  bootstrapSerialWorkbench();
}
