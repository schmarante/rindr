// Small JSON reader/writer for the headers of the accelerator protocol (service.cpp): objects, arrays, strings, numbers,
// booleans, null. Enough for what RINDR sends – no streaming, no comments.
#pragma once
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace json {

struct Value {
    enum class Type { Null, Bool, Number, String, Array, Object } type = Type::Null;
    bool b = false;
    double n = 0;
    std::string s;
    std::vector<Value> a;
    std::map<std::string, Value> o;

    bool isNull() const { return type == Type::Null; }
    bool has(const std::string& k) const { return type == Type::Object && o.count(k) > 0; }
    const Value& operator[](const std::string& k) const {
        static const Value none;
        if (type != Type::Object) return none;
        auto it = o.find(k);
        return it == o.end() ? none : it->second;
    }
    const Value& operator[](size_t i) const {
        static const Value none;
        return type == Type::Array && i < a.size() ? a[i] : none;
    }
    size_t size() const { return type == Type::Array ? a.size() : type == Type::Object ? o.size() : 0; }
    std::string str(const std::string& fallback = "") const { return type == Type::String ? s : fallback; }
    double num(double fallback = 0) const { return type == Type::Number ? n : type == Type::Bool ? (b ? 1 : 0) : fallback; }
    int64_t i64(int64_t fallback = 0) const { return type == Type::Number ? (int64_t)n : fallback; }
    uint32_t u32(uint32_t fallback = 0) const { return type == Type::Number ? (uint32_t)n : fallback; }
    bool boolean(bool fallback = false) const { return type == Type::Bool ? b : type == Type::Number ? n != 0 : fallback; }
};

class Parser {
public:
    explicit Parser(const std::string& text) : t(text) {}
    Value parse() {
        Value v = value();
        ws();
        if (p != t.size()) fail("trailing characters");
        return v;
    }

private:
    const std::string& t;
    size_t p = 0;
    [[noreturn]] void fail(const char* what) { throw std::runtime_error(std::string("json: ") + what + " at " + std::to_string(p)); }
    void ws() { while (p < t.size() && (t[p] == ' ' || t[p] == '\n' || t[p] == '\r' || t[p] == '\t')) p++; }
    bool take(char c) { ws(); if (p < t.size() && t[p] == c) { p++; return true; } return false; }
    void expect(char c) { if (!take(c)) fail("unexpected character"); }
    Value value() {
        ws();
        if (p >= t.size()) fail("unexpected end");
        char c = t[p];
        Value v;
        if (c == '{') {
            p++;
            v.type = Value::Type::Object;
            if (take('}')) return v;
            do {
                ws();
                std::string k = string();
                expect(':');
                v.o[k] = value();
            } while (take(','));
            expect('}');
        } else if (c == '[') {
            p++;
            v.type = Value::Type::Array;
            if (take(']')) return v;
            do { v.a.push_back(value()); } while (take(','));
            expect(']');
        } else if (c == '"') {
            v.type = Value::Type::String;
            v.s = string();
        } else if (t.compare(p, 4, "true") == 0) { p += 4; v.type = Value::Type::Bool; v.b = true; }
        else if (t.compare(p, 5, "false") == 0) { p += 5; v.type = Value::Type::Bool; v.b = false; }
        else if (t.compare(p, 4, "null") == 0) { p += 4; }
        else {
            const char* start = t.c_str() + p;
            char* end = nullptr;
            v.n = strtod(start, &end);
            if (end == start) fail("bad value");
            p += (size_t)(end - start);
            v.type = Value::Type::Number;
        }
        return v;
    }
    std::string string() {
        if (p >= t.size() || t[p] != '"') fail("string expected");
        p++;
        std::string out;
        while (p < t.size() && t[p] != '"') {
            char c = t[p++];
            if (c != '\\') { out += c; continue; }
            if (p >= t.size()) fail("bad escape");
            char e = t[p++];
            switch (e) {
                case 'n': out += '\n'; break;
                case 't': out += '\t'; break;
                case 'r': out += '\r'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'u': {
                    if (p + 4 > t.size()) fail("bad \\u");
                    unsigned cp = (unsigned)strtoul(t.substr(p, 4).c_str(), nullptr, 16);
                    p += 4;
                    // UTF-16 surrogate pair
                    if (cp >= 0xD800 && cp <= 0xDBFF && p + 6 <= t.size() && t[p] == '\\' && t[p + 1] == 'u') {
                        unsigned lo = (unsigned)strtoul(t.substr(p + 2, 4).c_str(), nullptr, 16);
                        if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); p += 6; }
                    }
                    if (cp < 0x80) out += (char)cp;
                    else if (cp < 0x800) { out += (char)(0xC0 | (cp >> 6)); out += (char)(0x80 | (cp & 0x3F)); }
                    else if (cp < 0x10000) { out += (char)(0xE0 | (cp >> 12)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
                    else { out += (char)(0xF0 | (cp >> 18)); out += (char)(0x80 | ((cp >> 12) & 0x3F)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
                    break;
                }
                default: out += e;
            }
        }
        if (p >= t.size()) fail("unterminated string");
        p++;
        return out;
    }
};

inline Value parse(const std::string& text) { return Parser(text).parse(); }

// --- writing: a tiny builder for the replies ---
inline std::string quote(const std::string& s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        if (c == '"') out += "\\\"";
        else if (c == '\\') out += "\\\\";
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); out += b; }
        else out += (char)c;
    }
    return out + "\"";
}

class Object {
public:
    Object& set(const std::string& k, const std::string& v) { add(k, quote(v)); return *this; }
    Object& set(const std::string& k, const char* v) { add(k, quote(v)); return *this; }
    Object& set(const std::string& k, double v) { char b[64]; snprintf(b, sizeof b, "%.17g", v); add(k, b); return *this; }
    Object& set(const std::string& k, int v) { add(k, std::to_string(v)); return *this; }
    Object& set(const std::string& k, int64_t v) { add(k, std::to_string(v)); return *this; }
    Object& set(const std::string& k, uint32_t v) { add(k, std::to_string(v)); return *this; }
    Object& set(const std::string& k, uint64_t v) { add(k, std::to_string(v)); return *this; }
    Object& set(const std::string& k, bool v) { add(k, v ? "true" : "false"); return *this; }
    Object& raw(const std::string& k, const std::string& jsonText) { add(k, jsonText); return *this; }
    std::string str() const { return "{" + body + "}"; }

private:
    std::string body;
    void add(const std::string& k, const std::string& v) { if (!body.empty()) body += ","; body += quote(k) + ":" + v; }
};

}  // namespace json
