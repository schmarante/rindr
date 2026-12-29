// The toolchain's __uuidof knows only its own headers' interfaces. For all others: the compiler's __uuidof, i.e. the IID
// from __declspec(uuid("…")) (-fms-extensions).
#pragma once
#pragma clang system_header   // (Tint builds with warnings as errors)
#include <windows.h>
#pragma push_macro("__uuidof")
#undef __uuidof
template <typename T> constexpr const GUID& __mingw_uuidof() { return __uuidof(T); }
#pragma pop_macro("__uuidof")
