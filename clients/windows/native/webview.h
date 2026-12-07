// RINDR in windows of this program (WebView2 – the Chromium of the system's browser, on Windows 10/11): no browser to
// start, no port, no list of allowed addresses. Each window's page reaches the HQ accelerator (service.h) through a
// channel of its own: two rings in shared memory (page → here, here → page) with the protocol's messages, a short
// notification per message over the WebView's message channel (src/scripts/native/accelerator.js "webview").
#pragma once
#include <functional>
#include <memory>
#include <string>
#include "service.h"

namespace webview {

// the WebView2 runtime is installed (version: its version)
bool available(std::wstring* version = nullptr);

struct Options {
    std::wstring userDataDir;        // the windows' profile
    std::wstring browserArguments;   // e.g. the high-performance GPU, no throttling in the background
    bool accelerator = true;         // pages get a channel to service::serveLink
    bool devTools = false;           // F12 (development)
    // other messages of a page (JSON – not the accelerator's channel): from which window (an id for post)
    std::function<void(int window, const std::string& json)> onMessage;
    // a page asked for a channel of its own besides the accelerator's ({op: 'connect', name}): the program's end of it
    // (bytes both ways like the accelerator's; serve it on a thread of its own – receive blocks)
    std::function<void(int window, const std::string& name, std::shared_ptr<service::Link> link)> onChannel;
};

// runs the windows on this thread (message loop) – returns when the last one was closed
int run(const Options& options, const std::wstring& firstUrl);
// another window (any thread, once run() runs)
void open(const std::wstring& url);
// a message (JSON) to a window's page – window 0: to all (any thread)
void post(int window, const std::string& json);

}  // namespace webview
