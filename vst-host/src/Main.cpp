// RefThing's VST host: loads VST3 plugins into one audio graph, plays it to an
// audio device and shows the plugins' own windows. Started by the RefThing
// server, which drives it over stdin/stdout (Protocol.h, README.md).
//
//   refthing-vst-host --data <folder>
//
// <folder> keeps the list of installed plugins between runs.

#include "Engine.h"
#include "Protocol.h"

#include <cstdio>

#if JUCE_WINDOWS
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #include <windows.h>
#endif

namespace
{

juce::File dataFolder (const juce::StringArray& arguments)
{
    const auto flag = arguments.indexOf ("--data");

    if (flag >= 0 && flag + 1 < arguments.size())
        return juce::File::getCurrentWorkingDirectory().getChildFile (arguments[flag + 1]);

    return juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("refthing-vst-host");
}

#if JUCE_WINDOWS

/** "Vital.vst3+0x1a2b": the module an address is in, and where in it. */
void printAddress (const void* address)
{
    HMODULE module = nullptr;
    wchar_t path[MAX_PATH] = {};

    if (! GetModuleHandleExW (GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                              static_cast<LPCWSTR> (address), &module)
        || module == nullptr
        || GetModuleFileNameW (module, path, MAX_PATH) == 0)
    {
        std::fprintf (stderr, "  ?+%p\n", address);
        return;
    }

    const wchar_t* name = path;

    for (const wchar_t* c = path; *c != 0; ++c)
        if (*c == L'\\' || *c == L'/')
            name = c + 1;

    std::fprintf (stderr, "  %ls+0x%llx\n", name,
                  static_cast<unsigned long long> (static_cast<const char*> (address) - reinterpret_cast<const char*> (module)));
}

#endif

/** A plugin can take the host down. Where it happened goes to stderr (the
    server's log) on the way out: the modules named there say whose code it
    was. No heap here — it may be what broke. */
void crashed (void* details)
{
   #if JUCE_WINDOWS
    const auto* record = static_cast<EXCEPTION_POINTERS*> (details)->ExceptionRecord;

    std::fprintf (stderr, "refthing-vst-host crashed: exception 0x%08lx at\n", record->ExceptionCode);
    printAddress (record->ExceptionAddress);
    std::fputs ("called from\n", stderr);

    void* frames[48] = {};
    const auto count = CaptureStackBackTrace (0, 48, frames, nullptr);

    for (int i = 0; i < count; ++i)
        printAddress (frames[i]);
   #else
    juce::ignoreUnused (details);
    std::fputs ("refthing-vst-host crashed\n", stderr);
   #endif

    std::fflush (stderr);
}

int run (const juce::StringArray& arguments)
{
    // First: from here on nothing else can write into the protocol.
    refthing::Protocol protocol;

    juce::SystemStats::setApplicationCrashHandler (crashed);

    const juce::ScopedJuceInitialiser_GUI initialiser;

    {
        refthing::Engine engine (protocol, dataFolder (arguments));

        // When stdin ends the server is gone: so are we.
        protocol.start ([&engine] (const juce::var& message) { engine.handle (message); },
                        [&engine] { engine.quit(); });

        protocol.send (refthing::object ({ { "event", "ready" },
                                           { "version", REFTHING_VST_HOST_VERSION },
                                           { "max_plugins", refthing::maxPlugins } }));

        juce::MessageManager::getInstance()->runDispatchLoop();
        engine.shutDown();
    }

    return 0;
}

} // namespace

#if JUCE_WINDOWS

// Wide arguments: the data folder is under the user's profile, whose name
// can hold any character.
int wmain (int argc, wchar_t* argv[])
{
    juce::StringArray arguments;

    for (int i = 1; i < argc; ++i)
        arguments.add (juce::String (argv[i]));

    return run (arguments);
}

#else

int main (int argc, char* argv[])
{
    juce::StringArray arguments;

    for (int i = 1; i < argc; ++i)
        arguments.add (juce::String::fromUTF8 (argv[i]));

    return run (arguments);
}

#endif
