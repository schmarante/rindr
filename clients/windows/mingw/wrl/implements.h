// The few parts of <wrl/implements.h> and <wrl/event.h> that webview.cpp and the WebView2 SDK's options header use – the free
// toolchain of build-linux.sh has only ComPtr. COM objects with a reference count, their interfaces by IID; a lambda as a
// WebView2 handler. Classic COM only (no IInspectable, no weak references). Not used by the build with Visual Studio.
#pragma once
#include <windows.h>
#include <unknwn.h>
#include <wrl/client.h>
#include <atomic>
#include <new>
#include <tuple>
#include <type_traits>
#include <utility>

namespace Microsoft {
namespace WRL {

enum RuntimeClassType { ClassicCom = 2 };
template <unsigned int F> struct RuntimeClassFlags {};

namespace shim {
template <class T, class = void> struct IsList : std::false_type {};
template <class T> struct IsList<T, std::void_t<decltype(&T::findInterface)>> : std::true_type {};
// an entry of a list: an interface, or another Implements<…> with interfaces of its own
template <class T> void* find(T* self, REFIID iid) {
    if constexpr (IsList<T>::value) return self->findInterface(iid);
    else return IsEqualIID(iid, __uuidof(T)) ? static_cast<void*>(self) : nullptr;
}
}  // namespace shim

template <class Flags, class... I> struct Implements;
template <unsigned int F, class... I>
struct Implements<RuntimeClassFlags<F>, I...> : I... {
    void* findInterface(REFIID iid) {
        void* r = nullptr;
        ((r = r ? r : shim::find<I>(static_cast<I*>(this), iid)), ...);
        return r;
    }
    void* firstUnknown() { return static_cast<IUnknown*>(static_cast<std::tuple_element_t<0, std::tuple<I...>>*>(this)); }
};

template <class Flags, class First, class... I> class RuntimeClass;
template <unsigned int F, class First, class... I>
class RuntimeClass<RuntimeClassFlags<F>, First, I...> : public Implements<RuntimeClassFlags<F>, First, I...> {
public:
    STDMETHODIMP QueryInterface(REFIID iid, void** out) override {
        if (!out) return E_POINTER;
        // (always the same pointer for IUnknown: the object's identity)
        *out = IsEqualIID(iid, IID_IUnknown) ? identity() : this->findInterface(iid);
        if (!*out) return E_NOINTERFACE;
        AddRef();
        return S_OK;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return ++count_; }
    STDMETHODIMP_(ULONG) Release() override {
        const ULONG n = --count_;
        if (!n) delete this;
        return n;
    }

protected:
    RuntimeClass() = default;
    virtual ~RuntimeClass() = default;

private:
    template <class T> static void* unknownOf(T* p) {
        if constexpr (shim::IsList<T>::value) return p->firstUnknown();
        else return static_cast<IUnknown*>(p);
    }
    void* identity() { return unknownOf<First>(static_cast<First*>(this)); }
    std::atomic<ULONG> count_{ 1 };
};

/** a new object, its first reference held by the ComPtr */
template <class T, class... A> ComPtr<T> Make(A&&... a) {
    ComPtr<T> p;
    p.Attach(new (std::nothrow) T(std::forward<A>(a)...));
    return p;
}

namespace shim {
template <class M> struct InvokeOf;
template <class C, class... A> struct InvokeOf<HRESULT (STDMETHODCALLTYPE C::*)(A...)> {
    template <class I, class Fn> struct Handler final : RuntimeClass<RuntimeClassFlags<ClassicCom>, I> {
        explicit Handler(Fn f) : fn(std::move(f)) {}
        STDMETHODIMP Invoke(A... a) override { return fn(a...); }
        Fn fn;
    };
};
}  // namespace shim

/** a function as the handler interface I (its only method: Invoke) */
template <class I, class Fn> ComPtr<I> Callback(Fn&& fn) {
    using H = typename shim::InvokeOf<decltype(&I::Invoke)>::template Handler<I, std::decay_t<Fn>>;
    ComPtr<I> p;
    p.Attach(new (std::nothrow) H(std::forward<Fn>(fn)));
    return p;
}

}  // namespace WRL
}  // namespace Microsoft
