file(GLOB font_sources "${CMAKE_CURRENT_LIST_DIR}/fonts/*.c")
idf_component_register(
    SRCS "model.c" "ui.c" ${font_sources}
    INCLUDE_DIRS "include" "fonts"
    REQUIRES json
)
