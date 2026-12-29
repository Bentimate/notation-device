// For scripts/heap-check.sh: tells track.mjs about every malloc and free. Its table is outside the engine's memory, so that
// the engine uses its memory exactly as in the normal build.
#include <cstdlib>
#include <cstdint>
#include <emscripten.h>
extern "C" { void* __real_malloc(size_t); void __real_free(void*); void* __real_realloc(void*, size_t); void* __real_calloc(size_t, size_t); void* __real_memalign(size_t, size_t); void* __real_aligned_alloc(size_t, size_t); }
EM_JS(void, trk_on, (void* p, size_t n), { globalThis.TRK.on(p >>> 0, n); });
EM_JS(void, trk_off, (void* p), { globalThis.TRK.off(p >>> 0); });
extern "C" {
void* __wrap_malloc(size_t n) { void* p = __real_malloc(n); trk_on(p, n); return p; }
void __wrap_free(void* p) { trk_off(p); __real_free(p); }
void* __wrap_realloc(void* q, size_t n) { trk_off(q); void* p = __real_realloc(q, n); trk_on(p, n); return p; }
void* __wrap_calloc(size_t a, size_t n) { void* p = __real_calloc(a, n); trk_on(p, a * n); return p; }
void* __wrap_memalign(size_t a, size_t n) { void* p = __real_memalign(a, n); trk_on(p, n); return p; }
void* __wrap_aligned_alloc(size_t a, size_t n) { void* p = __real_aligned_alloc(a, n); trk_on(p, n); return p; }
}
