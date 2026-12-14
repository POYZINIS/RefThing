# RefThing's VST host: a small helper process that loads VST3 plugins,
# runs them in one audio graph and shows their own editor windows. The
# server (refthing-server, services/vst_host.rs) starts it and talks to it
# over stdin/stdout, one JSON object per line. See vst-host/README.md.
#
# Build it with scripts/build-vst-host.ps1 (finds the MSVC toolchain).

cmake_minimum_required(VERSION 3.22)

project(refthing_vst_host VERSION 0.1.1 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
# The static C runtime: the helper runs on a machine with no VC++ redistributable.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

# JUCE, pinned. Only the modules linked below are compiled in.
set(REFTHING_JUCE_TAG "9.0.7" CACHE STRING "The JUCE release this host builds against")
include(FetchContent)
FetchContent_Declare(
    JUCE
    GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
    GIT_TAG ${REFTHING_JUCE_TAG}
    GIT_SHALLOW TRUE
)
FetchContent_MakeAvailable(JUCE)

juce_add_console_app(refthing-vst-host
    PRODUCT_NAME "refthing-vst-host"
    COMPANY_NAME "RefThing"
)

target_sources(refthing-vst-host PRIVATE
    src/Main.cpp
    src/Protocol.cpp
    src/Engine.cpp
    src/EditorView.cpp
)

target_compile_definitions(refthing-vst-host PRIVATE
    REFTHING_VST_HOST_VERSION="${PROJECT_VERSION}"
    # Hosting: VST3 only.
    JUCE_PLUGINHOST_VST3=1
    JUCE_PLUGINHOST_VST=0
    JUCE_PLUGINHOST_AU=0
    JUCE_PLUGINHOST_LADSPA=0
    JUCE_PLUGINHOST_LV2=0
    JUCE_PLUGINHOST_ARA=0
    # Audio: the driver every Windows machine has (WASAPI, "Windows Audio").
    JUCE_WASAPI=1
    JUCE_DIRECTSOUND=0
    JUCE_ASIO=0
    JUCE_JACK=0
    # Nothing the host doesn't use.
    JUCE_WEB_BROWSER=0
    JUCE_USE_CURL=0
    JUCE_USE_CAMERA=0
    JUCE_STRICT_REFCOUNTEDPOINTER=1
    # A window of ours destroyed from outside (the app window it sat in went
    # away) takes its component off the desktop instead of leaving it dangling.
    JUCE_REMOVE_COMPONENT_FROM_DESKTOP_ON_WM_DESTROY=1
)

target_link_libraries(refthing-vst-host
    PRIVATE
        juce::juce_audio_devices
        juce::juce_audio_processors
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_lto_flags
)

# Symbols in a .pdb beside the build (never shipped): with it there, a crash's
# backtrace names functions. The exe records the .pdb's name only, not the
# path of the machine that built it.
if(MSVC)
    target_compile_options(refthing-vst-host PRIVATE /Zi)
    target_link_options(refthing-vst-host PRIVATE /DEBUG /OPT:REF /OPT:ICF "/PDBALTPATH:%_PDB%")
endif()

# One stable place for the built helper, whatever the generator calls its
# output folder: <build>/refthing-vst-host.exe. Put there by place.cmake,
# which also manages while the app is open and using the last one.
add_custom_command(TARGET refthing-vst-host POST_BUILD
    COMMAND ${CMAKE_COMMAND}
        -Dfrom=$<TARGET_FILE:refthing-vst-host>
        -Dto=${CMAKE_BINARY_DIR}/$<TARGET_FILE_NAME:refthing-vst-host>
        -P ${CMAKE_CURRENT_SOURCE_DIR}/place.cmake
    # ...and beside it the licence file that goes wherever the helper goes
    # (NOTICE.txt): JUCE's licence, the third-party ones, the AGPL.
    COMMAND ${CMAKE_COMMAND}
        -Djuce=${juce_SOURCE_DIR}
        -Djuce_tag=${REFTHING_JUCE_TAG}
        -Dhere=${CMAKE_CURRENT_SOURCE_DIR}
        -Dto=${CMAKE_BINARY_DIR}/refthing-vst-host.LICENSES.txt
        -P ${CMAKE_CURRENT_SOURCE_DIR}/notices.cmake
    VERBATIM
)
