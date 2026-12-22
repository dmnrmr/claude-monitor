# Screen simulator that runs on the host: renders a JSON state to a PNG with the same code
# as the firmware.
cmake_minimum_required(VERSION 3.16)
project(claude-monitor-sim C)
set(CMAKE_C_STANDARD 11)

set(ROOT ${CMAKE_CURRENT_LIST_DIR}/..)
set(LVGL_DIR ${ROOT}/firmware/managed_components/lvgl__lvgl)
set(UI_DIR ${ROOT}/firmware/components/ui)
if(NOT EXISTS ${LVGL_DIR}/lvgl.h)
  message(FATAL_ERROR "LVGL not found in ${LVGL_DIR}: run idf.py reconfigure in firmware/")
endif()
if(NOT DEFINED ENV{IDF_PATH})
  set(ENV{IDF_PATH} $ENV{HOME}/esp/esp-idf-v5.5.7)
endif()
set(CJSON_DIR $ENV{IDF_PATH}/components/json/cJSON)

file(GLOB_RECURSE LVGL_SOURCES ${LVGL_DIR}/src/*.c)
add_library(lvgl STATIC ${LVGL_SOURCES})
target_include_directories(lvgl PUBLIC ${LVGL_DIR} ${CMAKE_CURRENT_LIST_DIR})
target_compile_definitions(lvgl PUBLIC LV_CONF_INCLUDE_SIMPLE)

file(GLOB FONT_SOURCES ${UI_DIR}/fonts/*.c)
add_executable(ui-sim sim_main.c ${UI_DIR}/model.c ${UI_DIR}/ui.c ${FONT_SOURCES} ${CJSON_DIR}/cJSON.c)
target_include_directories(ui-sim PRIVATE ${UI_DIR}/include ${UI_DIR}/fonts ${CJSON_DIR})
target_compile_options(ui-sim PRIVATE -Wall -Wextra -Wno-unused-parameter)
target_link_libraries(ui-sim lvgl z m)
