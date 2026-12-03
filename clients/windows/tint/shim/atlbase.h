// Stand-in for ATL's atlbase.h (not installed): Tint's HLSL validator only uses CComPtr – WRL's ComPtr does the same
#pragma once
#include <wrl/client.h>
template <class T> using CComPtr = Microsoft::WRL::ComPtr<T>;
