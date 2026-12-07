// manager.h – the relay between viewers (WebSocket) and the manager page (its channel).
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <thread>
#include <vector>
#include "manager.h"
#include "ws.h"

namespace manager {

enum Kind : uint8_t { OPEN = 0, TEXT = 1, BINARY = 2, CLOSE = 3 };
static const uint64_t MAX_MESSAGE = 16ull << 20;   // a viewer's message (files come in pieces of a few MB)

static std::mutex viewersLock, pageLock;   // the list / sending to the page (one message after the other)
static std::map<uint32_t, std::shared_ptr<ws::Connection>> viewers;
static std::shared_ptr<service::Link> page;   // (under viewersLock)
static std::atomic<uint32_t> nextId{ 1 };
static ULONGLONG startedAt = 0;                 // (listen)
static std::atomic<bool> everAttached{ false };
static const ULONGLONG PAGE_WAIT_MS = 30000;    // longer without its page: it does not come (a RINDR without the manager)

static bool toPage(uint32_t id, Kind kind, const void* data, size_t size) {
    std::shared_ptr<service::Link> p;
    { std::lock_guard<std::mutex> l(viewersLock); p = page; }
    if (!p) return false;
    std::vector<uint8_t> f(5 + size);
    memcpy(f.data(), &id, 4);
    f[4] = kind;
    if (size) memcpy(f.data() + 5, data, size);
    std::lock_guard<std::mutex> l(pageLock);
    return p->send(f.data(), f.size());
}

static void serveViewer(std::shared_ptr<ws::Connection> c, uint32_t id, std::string address) {
    c->maxMessage = MAX_MESSAGE;
    {
        std::lock_guard<std::mutex> l(viewersLock);
        if (!page) {   // no manager page: starting, reloading – or its RINDR knows no manager page (--base)
            const bool never = !everAttached && GetTickCount64() - startedAt > PAGE_WAIT_MS;
            c->sendText(never ? "{\"type\":\"unavailable\",\"reason\":\"no-page\"}" : "{\"type\":\"unavailable\"}");
            c->close();
            return;
        }
        viewers[id] = c;
    }
    std::string hello = "{\"address\":\"" + address + "\",\"origin\":\"";
    for (char ch : c->origin) if (ch != '"' && ch != '\\' && (unsigned char)ch >= 0x20) hello += ch;
    hello += "\"}";
    toPage(id, OPEN, hello.data(), hello.size());
    ws::Message m;
    while (c->receive(m)) toPage(id, m.binary ? BINARY : TEXT, m.data.data(), m.data.size());
    {
        std::lock_guard<std::mutex> l(viewersLock);
        viewers.erase(id);
    }
    toPage(id, CLOSE, nullptr, 0);
    c->close();
}

bool listen() {
    auto* server = new ws::Server();
    server->path = "/rindr-manager";
    server->allowedOrigins = { "*" };
    if (!server->listen(MANAGER_PORT, true)) { delete server; return false; }
    startedAt = GetTickCount64();
    // (its page never asked for the channel: a RINDR from an address without the render manager)
    std::thread([]() {
        Sleep((DWORD)PAGE_WAIT_MS);
        if (!everAttached) fprintf(stderr, "render manager: the manager page did not connect - does the RINDR at --base have the render manager?\n");
    }).detach();
    std::thread([server]() {
        for (;;) {
            std::shared_ptr<ws::Connection> c(server->accept());
            if (!c) break;
            sockaddr_in peer = {};
            int len = sizeof peer;
            char ip[64] = "";
            if (getpeername((SOCKET)c->socket(), (sockaddr*)&peer, &len) == 0) inet_ntop(AF_INET, &peer.sin_addr, ip, sizeof ip);
            std::thread(serveViewer, c, nextId++, std::string(ip)).detach();
        }
    }).detach();
    return true;
}

void attach(std::shared_ptr<service::Link> link) {
    std::vector<std::shared_ptr<ws::Connection>> old;
    {
        std::lock_guard<std::mutex> l(viewersLock);
        page = link;
        everAttached = true;
        for (auto& [id, c] : viewers) old.push_back(c);
    }
    for (auto& c : old) c->close();   // (their threads end and clean up)
    // the page's frames to the viewers
    std::thread([link]() {
        std::vector<uint8_t> f;
        while (link->receive(f)) {
            if (f.size() < 5) continue;
            uint32_t id;
            memcpy(&id, f.data(), 4);
            std::shared_ptr<ws::Connection> c;
            {
                std::lock_guard<std::mutex> l(viewersLock);
                auto it = viewers.find(id);
                if (it != viewers.end()) c = it->second;
            }
            if (!c) continue;   // (gone meanwhile)
            if (f[4] == TEXT) c->sendText(std::string((const char*)f.data() + 5, f.size() - 5));
            else if (f[4] == BINARY) c->sendBinary(f.data() + 5, f.size() - 5);
            else if (f[4] == CLOSE) c->close();
        }
        std::lock_guard<std::mutex> l(viewersLock);
        if (page == link) page.reset();
    }).detach();
}

}  // namespace manager
