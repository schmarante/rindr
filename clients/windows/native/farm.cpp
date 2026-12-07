// farm.h – search and pairing of render nodes in the local network.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <map>
#include <mutex>
#include <thread>
#include <vector>
#include "farm.h"
#include "json.h"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "bcrypt.lib")

namespace farm {

static const char FIND[] = "RINDR-FIND 1";

static void startup() {
    static std::once_flag once;
    std::call_once(once, [] { WSADATA w; WSAStartup(MAKEWORD(2, 2), &w); });
}

static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

// HMAC-SHA256(password, text) as hex – proves a pairing knows the farm password (the offer differs every time)
static std::string proof(const std::string& password, const std::string& text) {
    unsigned char mac[32] = {};
    BCryptHash(BCRYPT_HMAC_SHA256_ALG_HANDLE, (PUCHAR)password.data(), (ULONG)password.size(), (PUCHAR)text.data(), (ULONG)text.size(), mac, sizeof mac);
    static const char* hex = "0123456789abcdef";
    std::string out;
    for (unsigned char b : mac) { out += hex[b >> 4]; out += hex[b & 15]; }
    return out;
}

static bool readLine(SOCKET s, std::string& line, size_t max = 4 << 20) {
    line.clear();
    char c;
    while (line.size() < max) {
        int n = recv(s, &c, 1, 0);
        if (n <= 0) return false;
        if (c == '\n') return true;
        line += c;
    }
    return false;
}
static bool sendLine(SOCKET s, const std::string& line) {
    std::string out = line + "\n";
    const char* p = out.data();
    size_t left = out.size();
    while (left) {
        int n = send(s, p, (int)std::min<size_t>(left, 1 << 20), 0);
        if (n <= 0) return false;
        p += n;
        left -= (size_t)n;
    }
    return true;
}

// --- node ---

static std::string randomId() {
    unsigned char b[6];
    BCryptGenRandom(nullptr, b, sizeof b, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    static const char* hex = "0123456789abcdef";
    std::string out;
    for (unsigned char x : b) { out += hex[x >> 4]; out += hex[x & 15]; }
    return out;
}

static void servePairing(SOCKET c, const NodeOptions& o) {
    DWORD timeout = 120000;
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, (const char*)&timeout, sizeof timeout);
    std::string line;
    auto reply = [&](const std::string& answer, const std::string& error) {
        json::Object r;
        if (!error.empty()) r.set("error", error); else r.set("answer", answer);
        sendLine(c, r.str());
    };
    if (readLine(c, line)) {
        try {
            json::Value h = json::parse(line);
            const std::string offer = h["offer"].str();
            if (h["op"].str() != "pair" || offer.empty()) reply("", "bad request");
            else if (!o.password.empty() && h["auth"].str() != proof(o.password, offer)) reply("", "password");
            else if (o.busy && o.busy()) reply("", "busy");
            else {
                std::mutex m;
                std::condition_variable cv;
                bool finished = false;
                std::string answer, error;
                o.pair(offer, [&](const std::string& a, const std::string& e) {
                    std::lock_guard<std::mutex> l(m);
                    if (finished) return;
                    answer = a; error = e; finished = true;
                    cv.notify_all();
                });
                std::unique_lock<std::mutex> l(m);
                if (!cv.wait_for(l, std::chrono::seconds(60), [&] { return finished; })) { finished = true; error = "timeout"; }
                l.unlock();
                reply(answer, error);
            }
        } catch (std::exception& e) { reply("", e.what()); }
    }
    closesocket(c);
}

bool serve(const NodeOptions& options) {
    startup();
    auto* o = new NodeOptions(options);
    const std::string id = randomId();
    SOCKET u = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    SOCKET t = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in a = {};
    a.sin_family = AF_INET;
    a.sin_port = htons(FARM_PORT);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    BOOL yes = TRUE;
    setsockopt(u, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char*)&yes, sizeof yes);
    setsockopt(t, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char*)&yes, sizeof yes);
    if (bind(u, (sockaddr*)&a, sizeof a) != 0 || bind(t, (sockaddr*)&a, sizeof a) != 0 || listen(t, 8) != 0) {
        fprintf(stderr, "render node: port %u taken (error %d) - another render node runs on this computer?\n", FARM_PORT, WSAGetLastError());
        closesocket(u); closesocket(t);
        return false;
    }
    // searches: answered with who this node is
    std::thread([u, o, id]() {
        char buf[512];
        for (;;) {
            sockaddr_in from = {};
            int len = sizeof from;
            int n = recvfrom(u, buf, sizeof buf - 1, 0, (sockaddr*)&from, &len);
            if (n <= 0) { if (WSAGetLastError() == WSAECONNRESET) continue; break; }
            buf[n] = 0;
            if (strncmp(buf, FIND, sizeof FIND - 1) != 0) continue;
            json::Object r;
            r.set("rindr", 1).set("id", id).set("name", o->name).set("gpu", o->gpu).set("rt", o->rayTracing)
             .set("locked", !o->password.empty()).set("busy", o->busy ? o->busy() : false);
            const std::string s = r.str();
            sendto(u, s.data(), (int)s.size(), 0, (sockaddr*)&from, len);
        }
    }).detach();
    // pairings
    std::thread([t, o]() {
        for (;;) {
            SOCKET c = accept(t, nullptr, nullptr);
            if (c == INVALID_SOCKET) break;
            std::thread([c, o]() { servePairing(c, *o); }).detach();
        }
    }).detach();
    return true;
}

// --- viewer ---

void watch(std::function<void(const std::string&)> onNodes) {
    startup();
    std::thread([onNodes]() {
        SOCKET u = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
        BOOL yes = TRUE;
        setsockopt(u, SOL_SOCKET, SO_BROADCAST, (const char*)&yes, sizeof yes);
        sockaddr_in any = {};
        any.sin_family = AF_INET;
        bind(u, (sockaddr*)&any, sizeof any);
        std::map<std::string, Node> nodes;
        std::string last = "-";
        double askedAt = 0;
        for (;;) {
            if (now() - askedAt > 2) {
                askedAt = now();
                // the whole local network, and this computer itself (a node next to the viewer)
                for (const char* to : { "255.255.255.255", "127.0.0.1" }) {
                    sockaddr_in d = {};
                    d.sin_family = AF_INET;
                    d.sin_port = htons(FARM_PORT);
                    inet_pton(AF_INET, to, &d.sin_addr);
                    sendto(u, FIND, (int)strlen(FIND), 0, (sockaddr*)&d, sizeof d);
                }
            }
            fd_set r;
            FD_ZERO(&r);
            FD_SET(u, &r);
            timeval tv = { 0, 300000 };
            if (select(0, &r, nullptr, nullptr, &tv) > 0) {
                char buf[2048];
                sockaddr_in from = {};
                int len = sizeof from;
                int n = recvfrom(u, buf, sizeof buf - 1, 0, (sockaddr*)&from, &len);
                if (n > 0) {
                    buf[n] = 0;
                    try {
                        json::Value h = json::parse(buf);
                        if (h["rindr"].num() == 1) {
                            Node& nd = nodes[h["id"].str()];
                            char ip[64];
                            inet_ntop(AF_INET, &from.sin_addr, ip, sizeof ip);
                            // (a node of this computer answers twice – the network's address wins over 127.0.0.1)
                            if (nd.address.empty() || nd.address == "127.0.0.1") nd.address = ip;
                            nd.id = h["id"].str(); nd.name = h["name"].str(); nd.gpu = h["gpu"].str();
                            nd.rayTracing = h["rt"].boolean(); nd.locked = h["locked"].boolean(); nd.busy = h["busy"].boolean();
                            nd.seenAt = now();
                        }
                    } catch (...) { /* not ours */ }
                }
            }
            for (auto it = nodes.begin(); it != nodes.end();) it = now() - it->second.seenAt > 7 ? nodes.erase(it) : std::next(it);
            std::string list = "[";
            for (auto& [k, nd] : nodes) {
                json::Object o;
                o.set("id", nd.id).set("name", nd.name).set("gpu", nd.gpu).set("address", nd.address)
                 .set("rt", nd.rayTracing).set("locked", nd.locked).set("busy", nd.busy);
                list += (list.size() > 1 ? "," : "") + o.str();
            }
            list += "]";
            if (list != last) { last = list; onNodes(list); }
        }
    }).detach();
}

bool pair(const std::string& address, const std::string& offer, const std::string& password, std::string& answer, std::string& error) {
    startup();
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in d = {};
    d.sin_family = AF_INET;
    d.sin_port = htons(FARM_PORT);
    if (inet_pton(AF_INET, address.c_str(), &d.sin_addr) != 1) { error = "bad address"; closesocket(s); return false; }
    DWORD timeout = 90000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char*)&timeout, sizeof timeout);
    if (connect(s, (sockaddr*)&d, sizeof d) != 0) { error = "unreachable"; closesocket(s); return false; }
    json::Object req;
    req.set("op", "pair").set("offer", offer);
    if (!password.empty()) req.set("auth", proof(password, offer));
    std::string line;
    bool ok = sendLine(s, req.str()) && readLine(s, line);
    closesocket(s);
    if (!ok) { error = "no answer"; return false; }
    try {
        json::Value h = json::parse(line);
        if (h.has("error")) { error = h["error"].str(); return false; }
        answer = h["answer"].str();
        return !answer.empty();
    } catch (std::exception& e) { error = e.what(); return false; }
}

}  // namespace farm
