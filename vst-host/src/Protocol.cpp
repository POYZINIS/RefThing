#include "Protocol.h"

#include <juce_events/juce_events.h>

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>

#if JUCE_WINDOWS
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #include <windows.h>
 #include <io.h>
#else
 #include <unistd.h>
#endif

namespace refthing
{

juce::var object (std::initializer_list<std::pair<const char*, juce::var>> fields)
{
    auto* result = new juce::DynamicObject();

    for (const auto& [name, value] : fields)
        result->setProperty (name, value);

    return juce::var (result);
}

Protocol::Protocol()
{
    std::fflush (stdout);

   #if JUCE_WINDOWS
    // Raw handles, not the C runtime's streams: a thread blocked reading the
    // C `stdin` holds its lock, and the runtime's exit would wait on it.
    input = GetStdHandle (STD_INPUT_HANDLE);

    HANDLE ours = nullptr;
    DuplicateHandle (GetCurrentProcess(), GetStdHandle (STD_OUTPUT_HANDLE),
                     GetCurrentProcess(), &ours, 0, FALSE, DUPLICATE_SAME_ACCESS);
    output = ours;

    // stdout becomes stderr (or nothing, when there is no stderr).
    if (_dup2 (_fileno (stderr), _fileno (stdout)) != 0)
    {
        FILE* nowhere = nullptr;
        freopen_s (&nowhere, "NUL", "w", stdout);
    }

    SetStdHandle (STD_OUTPUT_HANDLE, GetStdHandle (STD_ERROR_HANDLE));
   #else
    outputDescriptor = dup (STDOUT_FILENO);
    dup2 (STDERR_FILENO, STDOUT_FILENO);
   #endif
}

void Protocol::start (std::function<void (const juce::var&)> onMessage, std::function<void()> onClosed)
{
    // The thread outlives this object (it is blocked in a read when the host
    // exits), so it takes what it needs with it.
    std::thread ([input = input, onMessage = std::move (onMessage), onClosed = std::move (onClosed)]
    {
        juce::ignoreUnused (input);

        const auto deliver = [&onMessage] (const std::string& line)
        {
            juce::var message;
            const auto text = juce::String::fromUTF8 (line.data(), (int) line.size());

            // Anything that isn't a JSON object isn't a command.
            if (juce::JSON::parse (text, message).wasOk() && message.isObject())
                juce::MessageManager::callAsync ([onMessage, message] { onMessage (message); });
        };

        std::string pending;
        char chunk[16384];

        for (;;)
        {
            size_t got = 0;

           #if JUCE_WINDOWS
            DWORD read = 0;

            if (! ReadFile (static_cast<HANDLE> (input), chunk, (DWORD) sizeof (chunk), &read, nullptr) || read == 0)
                break;

            got = read;
           #else
            const auto read = ::read (STDIN_FILENO, chunk, sizeof (chunk));

            if (read <= 0)
                break;

            got = (size_t) read;
           #endif

            pending.append (chunk, got);

            for (auto end = pending.find ('\n'); end != std::string::npos; end = pending.find ('\n'))
            {
                auto line = pending.substr (0, end);
                pending.erase (0, end + 1);

                if (! line.empty() && line.back() == '\r')
                    line.pop_back();

                if (! line.empty())
                    deliver (line);
            }
        }

        juce::MessageManager::callAsync (onClosed);

        // Nothing keeps the host alive without its server: not a plugin
        // that won't let go, nor a dialog one of them left open.
        std::this_thread::sleep_for (std::chrono::seconds (5));
        std::_Exit (0);
    }).detach();
}

void Protocol::send (const juce::var& message)
{
    auto line = juce::JSON::toString (message, true).toStdString();
    line.push_back ('\n');

    const std::lock_guard<std::mutex> lock (writeLock);
    write (line.data(), line.size());
}

void Protocol::write (const char* bytes, size_t size)
{
    while (size > 0)
    {
       #if JUCE_WINDOWS
        DWORD written = 0;
        const auto step = (DWORD) juce::jmin (size, (size_t) 1 << 20);

        if (output == nullptr || ! WriteFile (static_cast<HANDLE> (output), bytes, step, &written, nullptr) || written == 0)
            return;
       #else
        const auto written = ::write (outputDescriptor, bytes, size);

        if (written <= 0)
            return;
       #endif

        bytes += written;
        size -= (size_t) written;
    }
}

} // namespace refthing
