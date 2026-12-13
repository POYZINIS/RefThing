# Writes the licence file that goes out with the built host:
#
#   cmake -Djuce=<JUCE's sources> -Djuce_tag=<its release> -Dhere=<vst-host/>
#         -Dto=<the file to write> -P notices.cmake
#
# NOTICE.txt (what the program is, under which licence, where its source is),
# then JUCE's licence and those of the third-party code compiled into the
# host, read from JUCE's own tree so they are the ones of the release built
# against, then the AGPL itself. A file that isn't where it is expected stops
# the build: a new JUCE release may have moved or added one, and the list
# below needs another look.

if(NOT juce OR NOT juce_tag OR NOT here OR NOT to)
    message(FATAL_ERROR "notices.cmake needs -Djuce, -Djuce_tag, -Dhere and -Dto")
endif()

# What the host links of JUCE's bundled third-party code (Windows, VST3
# hosting, no web view, no ASIO): name, licence file in JUCE's tree.
set(parts
    "VST3 SDK (Steinberg Media Technologies GmbH)|modules/juce_audio_processors_headless/format_types/VST3_SDK/LICENSE.txt"
    "zlib|modules/juce_core/zip/zlib/LICENSE"
    "HarfBuzz|modules/juce_graphics/fonts/harfbuzz/COPYING"
    "SheenBidi|modules/juce_graphics/unicode/sheenbidi/LICENSE"
    "LunaSVG|modules/juce_graphics/drawables/lunasvg/LICENSE"
    "PlutoVG|modules/juce_graphics/drawables/lunasvg/plutovg/LICENSE"
    "libpng|modules/juce_graphics/image_formats/pnglib/LICENSE"
    "libjpeg (Independent JPEG Group)|modules/juce_graphics/image_formats/jpglib/README"
    "libwebp|modules/juce_graphics/image_formats/libwebp/COPYING"
)

set(rule "\n================================================================================\n")

file(READ "${here}/NOTICE.txt" text)
string(REPLACE "@JUCE_TAG@" "${juce_tag}" text "${text}")

function(append title path)
    if(NOT EXISTS "${path}")
        message(FATAL_ERROR "notices.cmake: ${path} is missing (${title}). Check the list against this JUCE release.")
    endif()
    file(READ "${path}" body)
    set(text "${text}${rule}${title}${rule}\n${body}\n" PARENT_SCOPE)
endfunction()

append("JUCE ${juce_tag}" "${juce}/LICENSE.md")
foreach(part IN LISTS parts)
    string(REPLACE "|" ";" pair "${part}")
    list(GET pair 0 title)
    list(GET pair 1 path)
    append("${title}" "${juce}/${path}")
endforeach()
append("GNU Affero General Public License, version 3" "${here}/LICENSE-AGPL-3.0.txt")

file(WRITE "${to}" "${text}")
