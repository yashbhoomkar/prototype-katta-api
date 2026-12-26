// The inside of every C++ program: how it talks to the judge, what happens at each kind of mistake, and the bodies of
// the functions katta.h only declares. Compiled by us once, never with the reader's code.
//
// Its door (foreign/host.js holds the other side; runtime/katta/foreign/bridge.py answers):
//   call(text)  a request to the judge, {"client", "part", "op", "args", "file", "line"}; the answer's length, or -1: stop
//   take(at)    copies that answer into our memory
//   note(text)  why the program is about to stop, {"kind", "message", "file", "line"}
//   log(text)   what the reader printed
//
// Why "stop" is a trap and not an exception: catch (...) would catch an exception, and destructors would run on its way
// out, so a paused request would send a rollback. A trap does neither; host.js then puts the memory back (race.py).
#include <wasi/api.h>

#include <algorithm>
#include <array>
#include <bit>
#include <chrono>
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <cxxabi.h>
#include <typeinfo>

#include "katta.h"

// Why weak: a server file has setup() and no other entry point, and a missing one must be told, not fail to link.
[[gnu::weak]] void setup(katta::Router& app);
[[gnu::weak]] void on_message(const katta::Message& msg);

#define KATTA_IMPORT(name) extern "C" __attribute__((import_module("katta"), import_name(name)))
#define KATTA_EXPORT(name) extern "C" __attribute__((export_name(name)))
KATTA_IMPORT("call") int host_call(const char* text, int size);
KATTA_IMPORT("take") void host_take(char* into);
KATTA_IMPORT("note") void host_note(const char* text, int size);
KATTA_IMPORT("log") void host_log(const char* text, int size);

using namespace katta;

namespace {

// Why a function's own statics: the reader's global objects (Sql db("...")) are made before any global of this file
// is sure to exist.
struct Declared { std::string client, part, file; int line; };
std::vector<Declared>& declared() {
  static std::vector<Declared> list;
  return list;
}
Router& router() {
  static Router made;
  return made;
}
// The text that travels in and out of katta_run and katta_start.
std::string& exchange() {
  static std::string text;
  return text;
}
// Why: a client made after the start would escape the check of its arrow (client.h)
bool started = false;

// How many branches this run may still take (__sanitizer_cov_trace_pc_guard counts them down). Why not 0 at first: the
// reader's global objects are made before the judge can say a number.
long long steps_left = 1'000'000;

// Tells the host why, then stops for good.
[[noreturn]] void stop(const char* kind, const std::string& message, const char* file = nullptr, int line = 0) {
  Json why{{"kind", kind}, {"message", message}, {"file", file ? Json(file) : Json()}, {"line", line ? Json(line) : Json()}};
  const std::string text = why.dump();
  host_note(text.data(), static_cast<int>(text.size()));
  __builtin_trap();
}

// How much of the 256 KB stack may be used when a part is called. Why a limit here: the judge's Python runs on top of
// this call on the browser's own stack, and must never be the one to run out.
constexpr std::uintptr_t STACK_LEFT = 32 * 1024;

// One question to the judge and its answer.
Json ask(const Json& question) {
  char here;
  if (reinterpret_cast<std::uintptr_t>(&here) < STACK_LEFT) stop("RecursionLimitExceeded", "the request nested calls too deeply");
  const std::string text = question.dump();
  const int size = host_call(text.data(), static_cast<int>(text.size()));
  if (size < 0) __builtin_trap();
  std::string answer(static_cast<std::size_t>(size), '\0');
  host_take(answer.data());
  return Json::parse(answer);
}
// Why its own name: clock and chance come from the judge too, not from a part
Json ask_world(const char* op, Json::Array args = {}) {
  return ask({{"client", "world"}, {"op", op}, {"args", std::move(args)}}).at("ok");
}

// Throws the C++ class of a Python error. `kinds` is that error's class and its bases, nearest first, so an error with
// no class of its own here is still caught by its family. Why the client too: the clouds' clients share their classes, so
// only the client tells a failing queue from a failing table.
[[noreturn]] void raise(std::string_view client, const Json& error, std::string file, int line) {
  const auto kind = error.at("kind").get<std::string>();
  const auto message = error.at("message").get<std::string>();
  using Throw = void (*)(const std::string&, const std::string&, const std::string&, int);
#define KATTA_ERROR(client, python, cpp) \
  { client, python, [](const std::string& k, const std::string& m, const std::string& f, int l) { throw cpp(k, m, f, l); } }
  struct Rule { std::string_view client; const char* python; Throw thrower; };
  static constexpr Rule table[] = {
      KATTA_ERROR("sql", "UniqueViolation", UniqueViolation), KATTA_ERROR("sql", "NotNullViolation", NotNullViolation),
      KATTA_ERROR("sql", "CheckViolation", CheckViolation), KATTA_ERROR("sql", "ForeignKeyViolation", ForeignKeyViolation),
      KATTA_ERROR("sql", "IntegrityError", IntegrityError), KATTA_ERROR("sql", "QueryCanceled", QueryCanceled),
      KATTA_ERROR("sql", "DeadlockDetected", DeadlockDetected), KATTA_ERROR("sql", "LockNotAvailable", LockNotAvailable),
      KATTA_ERROR("sql", "SerializationFailure", SerializationFailure), KATTA_ERROR("sql", "OperationalError", DbUnavailable),
      KATTA_ERROR("sql", "Error", DbError),
      // Why a family of its own below each unavailable one: what is left is a mistake in the call
      KATTA_ERROR("redis", "ConnectionError", RedisUnavailable), KATTA_ERROR("redis", "TimeoutError", RedisUnavailable),
      KATTA_ERROR("redis", "RedisError", RedisError),
      KATTA_ERROR("kv", "ConditionalCheckFailedException", ConditionFailed), KATTA_ERROR("kv", "ParamValidationError", KvError),
      KATTA_ERROR("kv", "Unavailable", KvUnavailable), KATTA_ERROR("kv", "BotoCoreError", KvUnavailable), KATTA_ERROR("kv", "ClientError", KvError),
      KATTA_ERROR("queue", "ParamValidationError", QueueError), KATTA_ERROR("queue", "Unavailable", QueueUnavailable),
      KATTA_ERROR("queue", "BotoCoreError", QueueUnavailable), KATTA_ERROR("queue", "ClientError", QueueError),
      KATTA_ERROR("docs", "ConnectionFailure", DocsUnavailable), KATTA_ERROR("docs", "DuplicateKeyError", DuplicateKey),
      KATTA_ERROR("docs", "PyMongoError", DocsError), KATTA_ERROR("docs", "BSONError", DocsError),
      KATTA_ERROR("cql", "RequestExecutionException", CqlUnavailable), KATTA_ERROR("cql", "OperationTimedOut", CqlUnavailable),
      KATTA_ERROR("cql", "NoHostAvailable", CqlUnavailable), KATTA_ERROR("cql", "DriverException", CqlError),
      KATTA_ERROR("blob", "PreconditionFailed", ObjectExists), KATTA_ERROR("blob", "ParamValidationError", BlobError),
      KATTA_ERROR("blob", "Unavailable", BlobUnavailable), KATTA_ERROR("blob", "BotoCoreError", BlobUnavailable), KATTA_ERROR("blob", "ClientError", BlobError),
      KATTA_ERROR("search", "NotFoundError", SearchNotFound), KATTA_ERROR("search", "ConnectionError", SearchUnavailable),
      KATTA_ERROR("search", "Unavailable", SearchUnavailable), KATTA_ERROR("search", "OpenSearchException", SearchError),
      KATTA_ERROR("stream", "RetriableError", StreamUnavailable), KATTA_ERROR("stream", "KafkaError", StreamError),
      KATTA_ERROR("http", "HTTPError", HttpUnavailable),
  };
#undef KATTA_ERROR
  for (const Json& name : error.at("kinds"))
    for (const auto& [of, python, thrower] : table)
      if (of == client && name == Json(python)) thrower(kind, message, file, line);
  throw PartError(kind, message, file, line);
}

// "std::out_of_range" from the compiler's "St12out_of_range". Why by hand: the full demangler is 40 KB in each program.
std::string readable(const char* name) {
  static constexpr std::pair<const char*, const char*> basic[] = {{"i", "int"}, {"l", "long"}, {"x", "long long"}, {"d", "double"},
                                                                  {"b", "bool"}, {"c", "char"}, {"PKc", "const char*"}};
  for (const auto& [code, text] : basic) if (!std::strcmp(name, code)) return text;
  std::string out = std::strncmp(name, "St", 2) ? "" : "std";
  for (const char* p = name; *p;) {
    if (*p < '0' || *p > '9') { ++p; continue; }
    char* rest;
    const long size = std::strtol(p, &rest, 10);
    if (size > static_cast<long>(std::strlen(rest))) break;
    const std::string piece(rest, size);
    // Why left out: libc++ keeps its names in std::__2, which nobody writes
    if (piece.rfind("__", 0) != 0) out += (out.empty() ? "" : "::") + piece;
    p = rest + size;
  }
  return out;
}

// The error of the exception that is being handled, as the judge shows it: kind, message, and the reader's line if known.
Json current_error() {
  const auto record = [](const std::string& kind, const std::string& message, const std::string& file = "", int line = 0) -> Json {
    return {{"kind", kind}, {"message", message}, {"file", file.empty() ? Json() : Json(file)}, {"line", line ? Json(line) : Json()}};
  };
  const std::type_info* type = abi::__cxa_current_exception_type();
  const std::string name = type ? readable(type->name()) : "an unknown type";
  try {
    throw;
  } catch (const PartError& e) {
    return record(e.kind, e.what(), e.file, e.line);
  } catch (const std::bad_alloc&) {
    return record("MemoryLimitExceeded", "the request holds more than 64 MiB of memory");
  } catch (const JsonError& e) {
    return record("JsonError", e.what());
  } catch (const std::exception& e) {
    return record(name, e.what());
  } catch (...) {
    return record(name, "a value of type " + name + " was thrown and nothing caught it; throw a std::exception, or HttpError for an answer");
  }
}

// An answer for the front door. Why body only when there is one: Response(204) has none, which is not the same as null.
Json describe_response(const Response& answer) {
  Json out{{"status", answer.status}, {"headers", Json(answer.headers)}};
  if (answer.body) out["body"] = *answer.body;
  if (answer.location) out["location"] = *answer.location;
  return out;
}

// What the reader printed so far. Why at every end: libc keeps it until its buffer is full
void flush_log() { std::fflush(stdout); }

int give(std::string text) {
  exchange() = std::move(text);
  return static_cast<int>(exchange().size());
}

}  // namespace

// ---- what the judge calls ----

// Room for `size` bytes of input; the host writes them there.
KATTA_EXPORT("katta_room") char* katta_room(int size) {
  exchange().assign(static_cast<std::size_t>(size), '\0');
  return exchange().data();
}
KATTA_EXPORT("katta_text") const char* katta_text() { return exchange().data(); }

// The program's description: its routes, its clients, or why it could not start.
KATTA_EXPORT("katta_start") int katta_start(int steps) {
  steps_left = steps;
  Json out{{"error", nullptr}, {"routes", nullptr}, {"clients", Json::array()}, {"worker", on_message != nullptr}};
  try {
    if (setup) {
      setup(router());
      Json routes = Json::array();
      for (const auto& route : router().routes()) routes.push_back(route.described);
      out["routes"] = std::move(routes);
    }
  } catch (...) {
    out["error"] = current_error();
  }
  for (const auto& c : declared()) out["clients"].push_back({{"client", c.client}, {"part", c.part}, {"file", c.file}, {"line", c.line}});
  started = true;
  flush_log();
  return give(out.dump());
}

// One request: the message of `size` bytes in the room, the answer's length back.
KATTA_EXPORT("katta_run") int katta_run(int size, int steps) {
  // Why kept: a server can be asked again while it waits for its own answer, and each request has its own budget
  const long long before = std::exchange(steps_left, steps);
  std::string text;
  // Why the text is made inside the try: an answer that cannot be written (a number that is not finite) is the request's
  // error, and must not end the program
  try {
    const Json message = Json::parse(std::string_view(exchange().data(), static_cast<std::size_t>(size)));
    try {
      if (message.contains("message")) {
        const Json& m = message.at("message");
        // Why a value of its own and no bare call: it travels back as an answer, and a worker has none to give
        on_message({m.at("id").get<std::string>(), m.at("body").get<std::string>(), m.at("receive_count").get<int>(), m.at("receipt").get<std::string>(), m.value("key", "")});
        text = "{}";
      } else text = describe_response(router().routes().at(message.at("route").get<std::size_t>()).run(message)).dump();
    } catch (const HttpError& e) {
      text = Json{{"raised", true}, {"status", e.status}, {"body", e.body}, {"headers", Json(e.headers)}}.dump();
    }
  } catch (...) {
    text = Json{{"error", current_error()}}.dump();
  }
  steps_left = before;
  flush_log();
  return give(std::move(text));
}

// ---- mistakes the compiler's checks find ----

extern "C" {

// Called at every branch of the reader's code (-fsanitize-coverage=trace-pc-guard). Why a counter and not a clock: the
// same program stops at the same place in every browser and on the server.
void __sanitizer_cov_trace_pc_guard_init(std::uint32_t*, std::uint32_t*) {}
void __sanitizer_cov_trace_pc_guard(std::uint32_t*) {
  if (--steps_left >= 0) return;
  // Why no limit from here, and before anything else: the linker keeps one copy of a shared inline function, often the
  // reader's counted one, so writing the message below counts branches too and would stop itself for ever
  steps_left = LLONG_MAX;
  stop("TimeLimitExceeded", "the request ran too many steps; check for a loop that never ends");
}

// The place every one of the compiler's reports starts with.
struct Place { const char* file; std::uint32_t line, column; };
// Why one line each: the compiler calls them by these exact names (-fsanitize=..., docs of UndefinedBehaviorSanitizer)
#define KATTA_MISTAKE(name, args, kind, message) \
  [[noreturn]] void __ubsan_handle_##name args { stop(kind, message, at->file, static_cast<int>(at->line)); }
KATTA_MISTAKE(type_mismatch_v1_abort, (Place* at, void*), "NullPointer", "a null pointer was used")
KATTA_MISTAKE(add_overflow_abort, (Place* at, void*, void*), "IntegerOverflow", "this addition does not fit in its type")
KATTA_MISTAKE(sub_overflow_abort, (Place* at, void*, void*), "IntegerOverflow", "this subtraction does not fit in its type")
KATTA_MISTAKE(mul_overflow_abort, (Place* at, void*, void*), "IntegerOverflow", "this multiplication does not fit in its type")
KATTA_MISTAKE(negate_overflow_abort, (Place* at, void*), "IntegerOverflow", "this negation does not fit in its type")
KATTA_MISTAKE(divrem_overflow_abort, (Place* at, void*, void*), "DivisionByZero", "a division by zero")
KATTA_MISTAKE(out_of_bounds_abort, (Place* at, void*), "IndexOutOfRange", "this index is outside the array")
KATTA_MISTAKE(missing_return, (Place* at), "MissingReturn", "the function ended without returning a value")
KATTA_MISTAKE(missing_return_abort, (Place* at), "MissingReturn", "the function ended without returning a value")
#undef KATTA_MISTAKE

// A failed check inside the standard library. Its message is "<file>:<line>: libc++ Hardening assertion <code> failed: <words>".
[[noreturn]] void katta_library_check(const char* message) noexcept {
  const char* words = std::strstr(message, "failed: ");
  std::string text = words ? words + 8 : message;
  while (!text.empty() && text.back() == '\n') text.pop_back();
  stop("LibraryCheck", text);
}

// ---- what the C library would ask an operating system ----
// Why defined here: the program then has no door but ours (host.js refuses any other import), and two runs with the same
// seed read the same time and the same chance.

__wasi_errno_t __wasi_clock_time_get(__wasi_clockid_t, __wasi_timestamp_t, __wasi_timestamp_t* time) {
  *time = static_cast<__wasi_timestamp_t>(ask_world("now").get<std::int64_t>()) * 1'000'000;
  return 0;
}
int nanosleep(const struct timespec* time, struct timespec* left) {
  ask_world("sleep", {Json(static_cast<std::int64_t>(time->tv_sec) * 1000 + time->tv_nsec / 1'000'000)});
  if (left) *left = {};
  return 0;
}
int getentropy(void* into, std::size_t size) {
  const std::string hex = ask_world("random", {Json(size)}).get<std::string>();
  for (std::size_t i = 0; i < size; ++i) std::from_chars(&hex[2 * i], &hex[2 * i] + 2, static_cast<std::uint8_t*>(into)[i], 16);
  return 0;
}
__wasi_errno_t __wasi_fd_write(__wasi_fd_t, const __wasi_ciovec_t* pieces, std::size_t count, __wasi_size_t* written) {
  std::string text;
  for (std::size_t i = 0; i < count; ++i) text.append(reinterpret_cast<const char*>(pieces[i].buf), pieces[i].buf_len);
  host_log(text.data(), static_cast<int>(text.size()));
  *written = static_cast<__wasi_size_t>(text.size());
  return 0;
}
void __wasi_proc_exit(__wasi_exitcode_t) { stop("ProgramExit", "the program ended itself; a server keeps running, so return or throw"); }

// Input is empty, no file is open, no variable is set. Why they must exist: streams and std::format name all of them,
// also where they never use them.
__wasi_errno_t __wasi_fd_read(__wasi_fd_t, const __wasi_iovec_t*, std::size_t, __wasi_size_t* read) { *read = 0; return 0; }
__wasi_errno_t __wasi_fd_seek(__wasi_fd_t, __wasi_filedelta_t, __wasi_whence_t, __wasi_filesize_t*) { return __WASI_ERRNO_SPIPE; }
__wasi_errno_t __wasi_fd_close(__wasi_fd_t) { return 0; }
__wasi_errno_t __wasi_environ_sizes_get(__wasi_size_t* count, __wasi_size_t* size) { *count = *size = 0; return 0; }
__wasi_errno_t __wasi_environ_get(std::uint8_t**, std::uint8_t*) { return 0; }

// Dates of the C library. Why UTC everywhere: a server's clock is set to it, and a run must not depend on where it is.
void _tzset_js(long* zone, int* daylight, char* name, char* summer_name) {
  *zone = *daylight = 0;
  std::strcpy(name, "UTC");
  std::strcpy(summer_name, "UTC");
}
// Both give 0 for "done".
int _gmtime_js(time_t time, struct tm* out) {
  using namespace std::chrono;
  const sys_seconds at{seconds{time}};
  const auto day = floor<days>(at);
  const year_month_day date{day};
  const hh_mm_ss clock{at - day};
  out->tm_year = static_cast<int>(date.year()) - 1900;
  out->tm_mon = static_cast<int>(static_cast<unsigned>(date.month())) - 1;
  out->tm_mday = static_cast<int>(static_cast<unsigned>(date.day()));
  out->tm_hour = static_cast<int>(clock.hours().count());
  out->tm_min = static_cast<int>(clock.minutes().count());
  out->tm_sec = static_cast<int>(clock.seconds().count());
  out->tm_wday = static_cast<int>(weekday{day}.c_encoding());
  out->tm_yday = static_cast<int>((day - sys_days{date.year() / 1 / 1}).count());
  out->tm_isdst = 0;
  return 0;
}
int _localtime_js(time_t time, struct tm* out) { return _gmtime_js(time, out); }
// Why written back: mktime also puts a date like the 32nd in order
time_t _timegm_js(struct tm* from) {
  using namespace std::chrono;
  // Why the month apart: a tm may hold month 14, which a calendar date refuses
  const auto month = year{from->tm_year + 1900} / January / 1 + months{from->tm_mon};
  const auto at = sys_days{month} + days{from->tm_mday - 1} + hours{from->tm_hour} + minutes{from->tm_min} + seconds{from->tm_sec};
  const time_t time = at.time_since_epoch().count();
  _gmtime_js(time, from);
  return time;
}
time_t _mktime_js(struct tm* from) { return _timegm_js(from); }

// Why empty: Emscripten tells its page of a larger memory here; host.js looks at the size itself.
void emscripten_notify_memory_growth(std::size_t) {}

}  // extern "C"

// ---- the bodies of katta.h ----

namespace katta {

Client::Client(const char* kind, std::string part, Where at) : kind_(kind), part_(std::move(part)) {
  if (started)
    throw PartError("ClientNotDeclared", "make this client at the top of the file, so its arrow can be checked", at.file_name(), static_cast<int>(at.line()));
  declared().push_back({kind_, part_, at.file_name(), static_cast<int>(at.line())});
}

Json Client::call(const char* op, Json::Array args, const Where& at) const {
  const int line = static_cast<int>(at.line());
  Json answer = ::ask({{"client", kind_}, {"part", part_}, {"op", op}, {"args", std::move(args)}, {"file", at.file_name()}, {"line", line}});
  if (answer.contains("error")) raise(kind_, answer.at("error"), at.file_name(), line);
  return std::move(answer["ok"]);
}

// ---- the clients whose operations are methods of our Python ones ----

namespace {
// Why: an option that was not given must not be sent; the store tells "not given" from "empty"
void add(Json& to, const char* name, const std::string& text) { if (!text.empty()) to[name] = text; }
void add(Json& to, const char* name, bool on) { if (on) to[name] = true; }
void add(Json& to, const char* name, const Json& value) { if (!value.is_null() && !(value.is_object() && value.empty())) to[name] = value; }
void add(Json& to, const char* name, const std::map<std::string, std::string>& names) { if (!names.empty()) to[name] = Json(names); }
template <class T> void add(Json& to, const char* name, const std::optional<T>& value) { if (value) to[name] = Json(*value); }
std::optional<Json> maybe(Json value) { return value.is_null() ? std::nullopt : std::optional<Json>(std::move(value)); }
}  // namespace

bool Redis::set(const std::string& key, const Json& value, SetOptions options, Where at) const {
  Json named = Json::object();
  add(named, "ex", options.ex);
  add(named, "px", options.px);
  add(named, "nx", options.nx);
  add(named, "xx", options.xx);
  add(named, "keepttl", options.keepttl);
  return yes(ask("set", {key, value}, std::move(named), at));
}
std::vector<std::optional<std::string>> Redis::mget(const std::vector<std::string>& keys, Where at) const {
  return run<std::vector<std::optional<std::string>>>("mget", {Json(texts(keys))}, at);
}
int Redis::hset(const std::string& key, const std::map<std::string, Json>& fields, Where at) const {
  return ask("hset", {key}, {{"mapping", Json(fields)}}, at).get<int>();
}
int Redis::zadd(const std::string& key, const std::map<std::string, double>& scores, ZaddOptions options, Where at) const {
  Json named = Json::object();
  add(named, "nx", options.nx);
  add(named, "xx", options.xx);
  add(named, "ch", options.ch);
  add(named, "gt", options.gt);
  add(named, "lt", options.lt);
  return ask("zadd", {key, Json(scores)}, std::move(named), at).get<int>();
}
std::vector<Redis::Scored> Redis::scored(const char* method, const std::string& key, long long from, long long to, const Where& at) const {
  std::vector<Scored> out;
  for (const Json& pair : ask(method, {key, from, to}, {{"withscores", true}}, at)) out.emplace_back(pair.at(0).get<std::string>(), pair.at(1).get<double>());
  return out;
}

std::optional<Json> Kv::get(const Json& key, KvRead options, Where at) const {
  Json named{{"Key", key}};
  add(named, "ConsistentRead", options.consistent);
  add(named, "ProjectionExpression", options.projection);
  add(named, "ExpressionAttributeNames", options.names);
  return maybe(ask("get_item", {}, std::move(named), at).value("Item", Json()));
}
Json Kv::write(const char* method, Json params, const KvWrite& options, const Where& at) const {
  add(params, "ConditionExpression", options.condition);
  add(params, "ExpressionAttributeNames", options.names);
  add(params, "ExpressionAttributeValues", options.values);
  add(params, "ReturnValues", options.returns);
  return ask(method, {}, std::move(params), at).value("Attributes", Json());
}
Json Kv::put(const Json& item, KvWrite options, Where at) const { return write("put_item", {{"Item", item}}, options, at); }
Json Kv::update(const Json& key, const std::string& expression, KvWrite options, Where at) const {
  return write("update_item", {{"Key", key}, {"UpdateExpression", expression}}, options, at);
}
Json Kv::remove(const Json& key, KvWrite options, Where at) const { return write("delete_item", {{"Key", key}}, options, at); }
KvPage Kv::query(const std::string& key_condition, KvQuery options, Where at) const {
  Json named{{"KeyConditionExpression", key_condition}};
  add(named, "ExpressionAttributeNames", options.names);
  add(named, "ExpressionAttributeValues", options.values);
  add(named, "FilterExpression", options.filter);
  add(named, "ProjectionExpression", options.projection);
  add(named, "IndexName", options.index);
  add(named, "Limit", options.limit);
  add(named, "ConsistentRead", options.consistent);
  add(named, "ExclusiveStartKey", options.start);
  if (!options.forward) named["ScanIndexForward"] = false;
  const Json reply = ask("query", {}, std::move(named), at);
  return {reply.at("Items").items(), reply.value("LastEvaluatedKey", Json())};
}

std::string Queue::send(const Json& body, SendOptions options, Where at) const {
  Json named{{"MessageBody", body.is_string() ? body.get<std::string>() : body.dump()}};
  add(named, "DelaySeconds", options.delay_seconds);
  add(named, "MessageGroupId", options.group);
  add(named, "MessageDeduplicationId", options.deduplication);
  return ask("send_message", {}, std::move(named), at).at("MessageId").get<std::string>();
}
std::vector<Message> Queue::receive(ReceiveOptions options, Where at) const {
  Json named{{"MaxNumberOfMessages", options.max}, {"WaitTimeSeconds", options.wait_seconds}, {"AttributeNames", Json::array({"ApproximateReceiveCount"})}};
  add(named, "VisibilityTimeout", options.visibility_seconds);
  std::vector<Message> out;
  const Json reply = ask("receive_message", {}, std::move(named), at);
  for (const Json& m : reply.value("Messages", Json::array()))
    // Why through text: SQS sends the count as a text
    out.push_back({m.at("MessageId").get<std::string>(), m.at("Body").get<std::string>(),
                   std::atoi(m.at("Attributes").at("ApproximateReceiveCount").get<std::string>().c_str()), m.at("ReceiptHandle").get<std::string>()});
  return out;
}
void Queue::remove(const Message& message, Where at) const { ask("delete_message", {}, {{"ReceiptHandle", message.receipt}}, at); }
void Queue::hide(const Message& message, int seconds, Where at) const {
  ask("change_message_visibility", {}, {{"ReceiptHandle", message.receipt}, {"VisibilityTimeout", seconds}}, at);
}

namespace {
// Why a list of pairs: the order of a sort matters, and pymongo's own form is this one
Json pairs(const Json& keys) {
  Json out = Json::array();
  for (const auto& [name, way] : keys.members()) out.push_back(Json::array({name, way}));
  return out;
}
Json find_named(const FindOptions& options) {
  Json named = Json::object();
  add(named, "projection", options.fields);
  if (!options.sort.is_null()) named["sort"] = pairs(options.sort);
  if (options.skip) named["skip"] = options.skip;
  if (options.limit) named["limit"] = options.limit;
  return named;
}
UpdateResult updated(const Json& reply) {
  return {reply.at("matched_count").get<int>(), reply.at("modified_count").get<int>(), reply.at("upserted_id")};
}
}  // namespace

Json Docs::insert_one(const Json& document, Where at) const { return ask("insert_one", {document}, Json::object(), at).at("inserted_id"); }
std::vector<Json> Docs::insert_many(const std::vector<Json>& documents, Where at) const {
  return ask("insert_many", {Json(documents)}, Json::object(), at).at("inserted_ids").items();
}
std::vector<Json> Docs::find(const Json& filter, FindOptions options, Where at) const { return ask("find", {filter}, find_named(options), at).items(); }
std::optional<Json> Docs::find_one(const Json& filter, FindOptions options, Where at) const {
  Json named = find_named(options);
  // Why dropped: one document is the limit already
  named.erase("limit");
  return maybe(ask("find_one", {filter}, std::move(named), at));
}
long long Docs::count(const Json& filter, Where at) const { return ask("count_documents", {filter}, Json::object(), at).get<long long>(); }
UpdateResult Docs::update_one(const Json& filter, const Json& update, UpsertOptions options, Where at) const {
  return updated(ask("update_one", {filter, update}, {{"upsert", options.upsert}}, at));
}
UpdateResult Docs::update_many(const Json& filter, const Json& update, UpsertOptions options, Where at) const {
  return updated(ask("update_many", {filter, update}, {{"upsert", options.upsert}}, at));
}
std::optional<Json> Docs::find_one_and_update(const Json& filter, const Json& update, FindAndUpdateOptions options, Where at) const {
  Json named{{"upsert", options.upsert}, {"return_document", options.after}};
  add(named, "projection", options.fields);
  if (!options.sort.is_null()) named["sort"] = pairs(options.sort);
  return maybe(ask("find_one_and_update", {filter, update}, std::move(named), at));
}
int Docs::delete_one(const Json& filter, Where at) const { return ask("delete_one", {filter}, Json::object(), at).at("deleted_count").get<int>(); }
int Docs::delete_many(const Json& filter, Where at) const { return ask("delete_many", {filter}, Json::object(), at).at("deleted_count").get<int>(); }
std::string Docs::create_index(const Json& keys, IndexOptions options, Where at) const {
  Json named{{"unique", options.unique}};
  add(named, "expireAfterSeconds", options.expire_after_seconds);
  return ask("create_index", {pairs(keys)}, std::move(named), at).get<std::string>();
}

Json Cql::run(const Text& cql, Json::Array values) const { return call("execute", {Json(cql.text), Json(std::move(values))}, cql.at); }

Record Stream::send(const std::string& key, const Json& value, Where at) const {
  const Json reply = ask("send", {}, {{"key", key}, {"value", value}}, at);
  return {reply.at("partition").get<int>(), reply.at("offset").get<long long>()};
}

void Search::index(const std::string& index, const std::string& id, const Json& document, IndexingOptions options, Where at) const {
  Json named{{"index", index}, {"id", id}, {"body", document}};
  add(named, "refresh", options.refresh);
  ask("index", {}, std::move(named), at);
}
std::optional<Json> Search::get(const std::string& index, const std::string& id, Where at) const {
  try {
    return ask("get", {}, {{"index", index}, {"id", id}}, at).at("_source");
  } catch (const SearchNotFound&) {
    return std::nullopt;
  }
}
bool Search::remove(const std::string& index, const std::string& id, IndexingOptions options, Where at) const {
  Json named{{"index", index}, {"id", id}};
  add(named, "refresh", options.refresh);
  try {
    ask("delete", {}, std::move(named), at);
    return true;
  } catch (const SearchNotFound&) {
    return false;
  }
}
Json Search::search(const std::string& index, const Json& body, Where at) const { return ask("search", {}, {{"index", index}, {"body", body}}, at); }

void Blob::put(const std::string& key, const std::string& content, PutOptions options, Where at) const {
  Json named{{"Key", key}, {"Body", content}};
  add(named, "ContentType", options.content_type);
  add(named, "Metadata", options.metadata);
  if (options.only_new) named["IfNoneMatch"] = "*";
  ask("put_object", {}, std::move(named), at);
}
std::optional<std::string> Blob::get(const std::string& key, Where at) const {
  // Why the Python side says "nothing": there a missing object is an error of the same class as a refused call
  const Json reply = ask("get_object", {}, {{"Key", key}}, at);
  if (reply.is_null()) return std::nullopt;
  return reply.at("Body").get<std::string>();
}
std::optional<ObjectInfo> Blob::head(const std::string& key, Where at) const {
  const Json reply = ask("head_object", {}, {{"Key", key}}, at);
  if (reply.is_null()) return std::nullopt;
  return ObjectInfo{reply.at("ContentLength").get<long long>(), reply.value("ContentType", ""), reply.value("Metadata", std::map<std::string, std::string>{})};
}
void Blob::remove(const std::string& key, Where at) const { ask("delete_object", {}, {{"Key", key}}, at); }
std::vector<std::string> Blob::list(const std::string& prefix, int limit, Where at) const {
  std::vector<std::string> out;
  const Json reply = ask("list_objects_v2", {}, {{"Prefix", prefix}, {"MaxKeys", limit}}, at);
  for (const Json& object : reply.value("Contents", Json::array())) out.push_back(object.at("Key").get<std::string>());
  return out;
}

Reply Http::send(const char* method, const std::string& path, const Json* body, const HttpOptions& options, const Where& at) const {
  Json named{{"timeout", options.timeout_ms.value_or(settings_.timeout_ms) / 1000.0}};
  add(named, "headers", options.headers);
  add(named, "params", options.query);
  if (body) named["json"] = *body;
  const Json reply = ask("request", {method, path}, std::move(named), at);
  return {reply.at("status").get<int>(), reply.at("headers").get<std::map<std::string, std::string>>(), reply.at("body").get<std::string>()};
}
void Reply::expect_ok(Where at) const {
  if (!ok()) throw HttpRefused("HTTPStatusError", "the service answered " + std::to_string(status), at.file_name(), static_cast<int>(at.line()));
}

// ---- small helpers ----

std::int64_t now_ms() { return ask_world("now").get<std::int64_t>(); }
std::string sha256(std::string_view text) {
  // The first 32 bits of the broken part of the cube roots of the first 64 primes (FIPS 180-4)
  static constexpr std::uint32_t K[] = {
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
      0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
      0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
      0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
      0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
      0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
  std::array<std::uint32_t, 8> state{0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  // The text, a 1 bit, zeros up to a whole block, and the text's length in bits
  std::string data(text);
  data += static_cast<char>(0x80);
  while (data.size() % 64 != 56) data += '\0';
  for (int shift = 56; shift >= 0; shift -= 8) data += static_cast<char>(static_cast<std::uint64_t>(text.size()) * 8 >> shift);
  for (std::size_t block = 0; block < data.size(); block += 64) {
    std::uint32_t w[64];
    for (int i = 0; i < 16; ++i) {
      w[i] = 0;
      for (int b = 0; b < 4; ++b) w[i] = w[i] << 8 | static_cast<std::uint8_t>(data[block + i * 4 + b]);
    }
    for (int i = 16; i < 64; ++i)
      w[i] = w[i - 16] + (std::rotr(w[i - 15], 7) ^ std::rotr(w[i - 15], 18) ^ w[i - 15] >> 3) + w[i - 7] +
             (std::rotr(w[i - 2], 17) ^ std::rotr(w[i - 2], 19) ^ w[i - 2] >> 10);
    auto [a, b, c, d, e, f, g, h] = state;
    for (int i = 0; i < 64; ++i) {
      const std::uint32_t one = h + (std::rotr(e, 6) ^ std::rotr(e, 11) ^ std::rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
      const std::uint32_t two = (std::rotr(a, 2) ^ std::rotr(a, 13) ^ std::rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g, g = f, f = e, e = d + one, d = c, c = b, b = a, a = one + two;
    }
    const std::array<std::uint32_t, 8> round{a, b, c, d, e, f, g, h};
    for (int i = 0; i < 8; ++i) state[i] += round[i];
  }
  std::string out;
  for (const std::uint32_t word : state)
    for (int shift = 28; shift >= 0; shift -= 4) out += "0123456789abcdef"[word >> shift & 15];
  return out;
}
std::string random_id(int bytes) {
  static constexpr char letters[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  std::vector<std::uint8_t> chance(static_cast<std::size_t>(std::max(bytes, 1)));
  getentropy(chance.data(), chance.size());
  std::string out;
  // Six bits a letter, the last ones filled up with zeros, as base64 for addresses does
  for (std::size_t bit = 0; bit < chance.size() * 8; bit += 6) {
    const unsigned two = chance[bit / 8] << 8 | (bit / 8 + 1 < chance.size() ? chance[bit / 8 + 1] : 0);
    out += letters[two >> (10 - bit % 8) & 63];
  }
  return out;
}

// ---- sql ----

Json SqlRunner::run(const Text& sql, Json::Array values) const {
  return call("execute", {Json(sql.text), Json(std::move(values))}, sql.at);
}

std::vector<Row> Row::all(const Json& reply) {
  std::vector<Row> out;
  // Why empty: an UPDATE without RETURNING has no rows, and a loop over them simply does nothing
  if (reply.at("columns").is_null()) return out;
  const auto columns = std::make_shared<const std::vector<std::string>>(reply.at("columns").get<std::vector<std::string>>());
  for (const Json& row : reply.at("rows")) out.emplace_back(columns, row.items());
  return out;
}

const Json& Row::operator[](std::string_view column) const {
  for (std::size_t i = 0; i < columns_->size(); ++i) if ((*columns_)[i] == column) return values_[i];
  throw std::out_of_range("the row has no column \"" + std::string(column) + "\"");
}
const Json& Row::operator[](int column) const {
  if (column < 0 || column >= static_cast<int>(values_.size())) throw std::out_of_range("the row has no column " + std::to_string(column));
  return values_[static_cast<std::size_t>(column)];
}
Json Row::json() const {
  Json out = Json::object();
  for (std::size_t i = 0; i < columns_->size(); ++i) out[(*columns_)[i]] = values_[i];
  return out;
}

Transaction Sql::begin(Where at) const { return {*this, call("enter", {}, at).at("token")}; }
Transaction Transaction::begin(Where at) const { return {*this, call("enter", {}, at).at("token")}; }

void Transaction::commit(Where at) {
  if (!open_) throw DbError("ProgrammingError", "this transaction has already ended", at.file_name(), static_cast<int>(at.line()));
  // Why closed first: a COMMIT that fails has ended the transaction too, and must not be followed by a rollback
  open_ = false;
  call("exit", {token_, true}, at);
}
void Transaction::rollback(Where at) {
  if (!std::exchange(open_, false)) return;
  call("exit", {token_, false}, at);
}
Transaction::~Transaction() {
  // Why the error is dropped: the reason this scope was left (an exception, an early return) is what the reader must see
  try { rollback(); } catch (const std::exception&) {}
}

// ---- http ----

Request detail::read_request(const Json& message) {
  return {message.at("method").get<std::string>(), message.at("path").get<std::string>(), message.at("headers").get<Headers>(),
          message.at("query").get<Headers>(), message.at("body").get<std::string>(), message.at("client_ip").get<std::string>()};
}

// ---- json ----

namespace {

void write_text(std::string& out, std::string_view text) {
  out += '"';
  for (const char c : text) {
    const auto code = static_cast<unsigned char>(c);
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if (c == '\n') out += "\\n";
    else if (code < 0x20) { char hex[7]; std::snprintf(hex, sizeof hex, "\\u%04x", code); out += hex; }
    else out += c;
  }
  out += '"';
}

void write(std::string& out, const Json& value) {
  if (value.is_null()) out += "null";
  else if (value.is_bool()) out += value.get<bool>() ? "true" : "false";
  else if (value.is_integer()) out += std::to_string(value.get<std::int64_t>());
  else if (value.is_number()) {
    const double number = value.get<double>();
    if (!std::isfinite(number)) throw JsonError("a number that is not finite cannot be written as JSON");
    char text[32];
    // Why up to 17 digits: the shortest text that reads back as the same number, as Python writes it. Why not
    // std::to_chars: its tables are a third of a program
    for (int digits = 15; digits <= 17; ++digits) {
      std::snprintf(text, sizeof text, "%.*g", digits, number);
      if (std::strtod(text, nullptr) == number) break;
    }
    out += text;
    // Why ".0": 3.0 must stay a number with a fraction, as in the Python answer
    if (!std::strpbrk(text, ".e")) out += ".0";
  } else if (value.is_string()) write_text(out, value.get<std::string>());
  else if (value.is_array()) {
    out += '[';
    const char* comma = "";
    for (const Json& item : value.items()) { out += std::exchange(comma, ","); write(out, item); }
    out += ']';
  } else {
    out += '{';
    const char* comma = "";
    for (const auto& [key, item] : value.members()) { out += std::exchange(comma, ","); write_text(out, key); out += ':'; write(out, item); }
    out += '}';
  }
}

// A JSON reader. Why depth is limited: a body of ten thousand "[" must be refused, not run out of stack.
class Parser {
 public:
  explicit Parser(std::string_view text) : at_(text.data()), end_(text.data() + text.size()), start_(at_) {}

  Json whole() {
    Json out = value(0);
    space();
    if (at_ != end_) fail("something follows the value");
    return out;
  }

 private:
  static constexpr int MAX_DEPTH = 200;

  [[noreturn]] void fail(const char* what) const { throw JsonError("this text is not JSON: " + std::string(what) + " at character " + std::to_string(at_ - start_)); }
  void space() { while (at_ != end_ && (*at_ == ' ' || *at_ == '\n' || *at_ == '\t' || *at_ == '\r')) ++at_; }
  bool take(char c) { space(); if (at_ == end_ || *at_ != c) return false; ++at_; return true; }
  bool word(std::string_view w) {
    if (static_cast<std::size_t>(end_ - at_) < w.size() || std::string_view(at_, w.size()) != w) return false;
    at_ += w.size();
    return true;
  }

  Json value(int depth) {
    if (depth > MAX_DEPTH) fail("it is nested too deeply");
    space();
    if (at_ == end_) fail("it ends too early");
    if (*at_ == '"') return text();
    if (take('[')) {
      Json::Array items;
      if (take(']')) return items;
      do items.push_back(value(depth + 1)); while (take(','));
      if (!take(']')) fail("a ] is missing");
      return items;
    }
    if (take('{')) {
      Json out = Json::object();
      if (take('}')) return out;
      do {
        space();
        if (at_ == end_ || *at_ != '"') fail("a member needs a name");
        const std::string key = text();
        if (!take(':')) fail("a : is missing");
        out[key] = value(depth + 1);
      } while (take(','));
      if (!take('}')) fail("a } is missing");
      return out;
    }
    if (word("null")) return nullptr;
    if (word("true")) return true;
    if (word("false")) return false;
    return number();
  }

  Json number() {
    const char* from = at_;
    if (at_ != end_ && *at_ == '-') ++at_;
    if (at_ == end_ || *at_ < '0' || *at_ > '9') fail("a value was expected");
    while (at_ != end_ && ((*at_ >= '0' && *at_ <= '9') || *at_ == '.' || *at_ == 'e' || *at_ == 'E' || *at_ == '+' || *at_ == '-')) ++at_;
    std::int64_t whole;
    if (const auto read = std::from_chars(from, at_, whole); read.ec == std::errc() && read.ptr == at_) return whole;
    // Why also a whole number that is too large: it becomes a double, as in JavaScript, and get<int>() refuses it
    const std::string text(from, at_);
    char* rest;
    const double real = std::strtod(text.c_str(), &rest);
    if (*rest != '\0' || !std::isfinite(real)) fail("this number cannot be read");
    return real;
  }

  std::string text() {
    std::string out;
    for (++at_;;) {
      if (at_ == end_) fail("a text does not end");
      const char c = *at_++;
      if (c == '"') return out;
      if (c != '\\') { out += c; continue; }
      if (at_ == end_) fail("a text does not end");
      switch (const char e = *at_++) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'u': add_code(out); break;
        case '"': case '\\': case '/': out += e; break;
        default: fail("an unknown \\ sign");
      }
    }
  }

  unsigned hex4() {
    unsigned code = 0;
    if (end_ - at_ < 4 || std::from_chars(at_, at_ + 4, code, 16).ptr != at_ + 4) fail("\\u needs four digits");
    at_ += 4;
    return code;
  }
  // \uXXXX as UTF-8. Why pairs: a sign beyond 65,535 (an emoji) is written as two of them.
  void add_code(std::string& out) {
    unsigned code = hex4();
    if (code >= 0xD800 && code < 0xDC00 && end_ - at_ >= 6 && at_[0] == '\\' && at_[1] == 'u') {
      at_ += 2;
      const unsigned low = hex4();
      code = low >= 0xDC00 && low < 0xE000 ? 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00) : 0xFFFD;
    } else if (code >= 0xD800 && code < 0xE000) {
      code = 0xFFFD;  // Why: half a pair is no sign at all; this is the one Unicode has for "unreadable"
    }
    if (code < 0x80) out += static_cast<char>(code);
    else if (code < 0x800) { out += static_cast<char>(0xC0 | code >> 6); out += static_cast<char>(0x80 | (code & 63)); }
    else if (code < 0x10000) { out += static_cast<char>(0xE0 | code >> 12); out += static_cast<char>(0x80 | (code >> 6 & 63)); out += static_cast<char>(0x80 | (code & 63)); }
    else { out += static_cast<char>(0xF0 | code >> 18); out += static_cast<char>(0x80 | (code >> 12 & 63)); out += static_cast<char>(0x80 | (code >> 6 & 63)); out += static_cast<char>(0x80 | (code & 63)); }
  }

  const char* at_;
  const char* end_;
  const char* start_;
};

}  // namespace

std::string Json::dump() const {
  std::string out;
  write(out, *this);
  return out;
}
Json Json::parse(std::string_view text) { return Parser(text).whole(); }

void Json::wrong(const char* wanted) const {
  std::string shown;
  // Why a try: the value may hold a number that cannot be written, and this error must still be told
  try { shown = dump(); } catch (const JsonError&) { shown = "a number that is not finite"; }
  if (shown.size() > 60) shown = shown.substr(0, 60) + "...";
  throw JsonError(std::string("expected ") + wanted + ", got " + shown);
}
std::int64_t Json::whole(std::int64_t low, std::int64_t high) const {
  std::int64_t out = 0;
  if (const auto* n = std::get_if<std::int64_t>(&value_)) out = *n;
  // Why a whole double too: a JSON 3.0 is the number 3, as the front door reads it
  else if (const auto* d = std::get_if<double>(&value_); d && *d == std::floor(*d) && std::fabs(*d) < 9.2e18) out = static_cast<std::int64_t>(*d);
  else wrong("a whole number");
  if (out < low || out > high) throw JsonError(std::to_string(out) + " does not fit in this integer type; use long long");
  return out;
}
double Json::real() const {
  if (const auto* d = std::get_if<double>(&value_)) return *d;
  if (const auto* n = std::get_if<std::int64_t>(&value_)) return static_cast<double>(*n);
  wrong("a number");
}

std::size_t Json::size() const {
  if (const auto* a = std::get_if<Array>(&value_)) return a->size();
  if (const auto* o = std::get_if<Object>(&value_)) return o->size();
  if (is_null()) return 0;
  wrong("a list or an object");
}
const Json::Array& Json::items() const {
  if (const auto* a = std::get_if<Array>(&value_)) return *a;
  wrong("a list");
}
const Json::Object& Json::members() const {
  if (const auto* o = std::get_if<Object>(&value_)) return *o;
  wrong("an object");
}
const Json* Json::find(std::string_view key) const {
  for (const auto& [name, item] : members()) if (name == key) return &item;
  return nullptr;
}
const Json& Json::at(std::string_view key) const {
  if (const Json* found = find(key)) return *found;
  throw JsonError("the object has no member \"" + std::string(key) + "\"");
}
const Json& Json::at(std::size_t index) const {
  const Array& list = items();
  if (index >= list.size()) throw JsonError("the list has " + std::to_string(list.size()) + " items, so there is none at " + std::to_string(index));
  return list[index];
}
Json& Json::operator[](std::string_view key) {
  // Why null becomes an object: `Json out; out["left"] = 3;` is how one is built up
  if (is_null()) value_ = Object{};
  if (const Json* found = find(key)) return const_cast<Json&>(*found);
  auto& list = std::get<Object>(value_);
  return list.emplace_back(std::string(key), Json()).second;
}
void Json::push_back(Json item) {
  if (is_null()) value_ = Array{};
  if (!is_array()) wrong("a list");
  std::get<Array>(value_).push_back(std::move(item));
}
void Json::erase(std::string_view key) {
  if (!is_object()) wrong("an object");
  std::erase_if(std::get<Object>(value_), [&](const Member& m) { return m.first == key; });
}

}  // namespace katta
