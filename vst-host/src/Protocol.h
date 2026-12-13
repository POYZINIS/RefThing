#pragma once

#include <juce_core/juce_core.h>

#include <functional>
#include <initializer_list>
#include <mutex>
#include <utility>

namespace refthing
{

/**
    The host's only connection to the outside: one JSON object per line, in
    on stdin (commands from the RefThing server) and out on stdout (replies
    and events). See vst-host/README.md for the messages.
*/
class Protocol
{
public:
    /** Takes the process's stdout for itself. Construct it before anything
        can print: from here on, text written to stdout (a plugin's own
        logging, say) goes to stderr and can't land inside a message. */
    Protocol();

    /** Starts reading commands. Both callbacks run on the message thread;
        `onClosed` when stdin ends — the server is gone. */
    void start (std::function<void (const juce::var&)> onMessage, std::function<void()> onClosed);

    /** Sends one message. Any thread. */
    void send (const juce::var& message);

private:
    void write (const char* bytes, size_t size);

    std::mutex writeLock;
    void* input = nullptr;   // HANDLE on Windows
    void* output = nullptr;
    int outputDescriptor = -1;   // elsewhere
};

/** A JSON object from its fields. */
juce::var object (std::initializer_list<std::pair<const char*, juce::var>> fields);

} // namespace refthing
