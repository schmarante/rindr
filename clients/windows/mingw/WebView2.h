// The WebView2 SDK's header for the free toolchain (build-linux.sh): its interfaces keep their IIDs (the toolchain's
// MIDL_INTERFACE drops them), __uuidof – also inside ComPtr – finds them (uuidof.h).
#pragma once
#include <unknwn.h>
#include "uuidof.h"
#pragma push_macro("MIDL_INTERFACE")
#undef MIDL_INTERFACE
#define MIDL_INTERFACE(x) struct __declspec(uuid(x))
#include_next <WebView2.h>
#pragma pop_macro("MIDL_INTERFACE")
