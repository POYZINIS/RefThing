# Puts the built host where the app looks for it:
#
#   cmake -Dfrom=<built exe> -Dto=<its stable place> -P place.cmake
#
# A host that is running (the app is open, with plugins) can't be written
# over — but it can be renamed. So it is moved aside: the app that is open
# keeps the one it has, and the next host that is started is the new one.

if(NOT from OR NOT to)
    message(FATAL_ERROR "place.cmake needs -Dfrom=<file> and -Dto=<file>")
endif()

# What earlier builds moved aside, where the host that held it has gone.
# (One still in use stays: removing it just doesn't happen.)
file(GLOB leftovers "${to}.old-*")
foreach(leftover IN LISTS leftovers)
    file(REMOVE "${leftover}")
endforeach()

file(COPY_FILE "${from}" "${to}" RESULT failed ONLY_IF_DIFFERENT)
if(NOT failed)
    return()
endif()

string(TIMESTAMP stamp "%Y%m%d%H%M%S")
file(RENAME "${to}" "${to}.old-${stamp}" RESULT stuck)
if(stuck)
    message(FATAL_ERROR "Can't replace ${to}: ${failed} (and it can't be moved aside: ${stuck})")
endif()

file(COPY_FILE "${from}" "${to}" RESULT failed)
if(failed)
    # Back as it was: an older host is better than none.
    file(RENAME "${to}.old-${stamp}" "${to}")
    message(FATAL_ERROR "Can't write ${to}: ${failed}")
endif()

message(STATUS "The host that is running keeps the old program; the next one started is the new one.")
