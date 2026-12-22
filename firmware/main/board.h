// Guition JC3248W535 board: ESP32-S3 with a 3.5" 320×480 display on an AXS15231B controller
// (QSPI); touch is built into the same controller (I2C). The display is used in landscape
// orientation, 480×320.
//
// The pins were checked against the V1.0 board schematic (the Spotpear "5-IO-pin-distribution"
// archive), pincfg.h from the manufacturer's demo, and the guition/guition_boards package.
// There is no reset GPIO for the display or touch: the panel's reset pin is tied to EN.
#pragma once

#include "driver/gpio.h"
#include "driver/spi_master.h"

// Display, QSPI
#define BOARD_LCD_HOST        SPI2_HOST
#define BOARD_LCD_CS          GPIO_NUM_45
#define BOARD_LCD_SCK         GPIO_NUM_47
#define BOARD_LCD_D0          GPIO_NUM_21
#define BOARD_LCD_D1          GPIO_NUM_48
#define BOARD_LCD_D2          GPIO_NUM_40
#define BOARD_LCD_D3          GPIO_NUM_39
#define BOARD_LCD_RST         GPIO_NUM_NC
#define BOARD_LCD_TE          GPIO_NUM_38
#define BOARD_LCD_PCLK_HZ     (40 * 1000 * 1000)

// The panel's native orientation is portrait.
#define BOARD_PANEL_W         320
#define BOARD_PANEL_H         480

// Backlight, PWM
#define BOARD_BACKLIGHT       GPIO_NUM_1
#define BOARD_BACKLIGHT_ON    1

// Touch, I2C
#define BOARD_TOUCH_SDA       GPIO_NUM_4
#define BOARD_TOUCH_SCL       GPIO_NUM_8
#define BOARD_TOUCH_INT       GPIO_NUM_3
#define BOARD_TOUCH_RST       GPIO_NUM_NC
#define BOARD_TOUCH_I2C_HZ    400000

// Rotation of the image into the panel's native orientation: 90 or 270 degrees. It decides
// which side the USB connector ends up on. The controller cannot rotate in hardware
// (MADCTL MV), so display.c rotates the frame. Here, 90 matches the 90-degree rotation in
// Espressif's LVGL 8 examples (x = touch_y, y = 319 − touch_x); LVGL 9 calls it
// LV_DISPLAY_ROTATION_270.
#define BOARD_ROTATION        90
