// What a server file is made of: setup(Router&), the routes, and what a handler takes and returns.
//
//   void setup(Router& app) {
//     app.post("/products/{product_id}/sales", 201, [](std::string product_id, Sale body) -> Json { ... });
//   }
//
// A handler takes the values of its path first, in the order of the path. After them, in any order: one body (a struct
// with fields(), a vector, a map or Json), Query<T>, and `const Request&`. It returns Json, anything that converts to it,
// or a Response. The front door checks path, query and body against these types and answers 422 before the handler runs.
#pragma once

#include <functional>
#include <source_location>
#include <string>
#include <tuple>
#include <type_traits>
#include <utility>
#include <vector>

#include "client.h"
#include "json.h"

namespace katta {

using Headers = std::map<std::string, std::string>;

// throw HttpError(409, {{"error", "sold_out"}}): ends the request with this answer.
struct HttpError : std::exception {
  int status;
  Json body;
  Headers headers;
  HttpError(int status, Json body = nullptr, Headers headers = {})
      : status(status), body(std::move(body)), headers(std::move(headers)) {}
  const char* what() const noexcept override { return "HttpError"; }
};

// What a new file's handlers do: the page calls such an endpoint "not written yet". Why an answer and not a mistake: a
// request to it must not look like a crash of the reader's program.
[[noreturn]] inline void not_written() { throw HttpError(501, {{"error", "not_written"}}); }

// The request as it came in. Header names are lower case.
struct Request {
  std::string method;
  std::string path;
  Headers headers;
  Headers query;
  std::string body;
  std::string client_ip;
};

// An answer with its own status or headers. Response(204), Response(202, {{"id", id}}).header("Location", url)
struct Response {
  int status = 200;
  std::optional<Json> body;
  Headers headers;
  // Why its own flag: a redirect's address is written into the header the way the front door writes it for Python
  std::optional<std::string> location;

  explicit Response(int status) : status(status) {}
  Response(int status, Json body) : status(status), body(std::move(body)) {}
  Response header(std::string name, std::string value) && {
    headers[std::move(name)] = std::move(value);
    return std::move(*this);
  }
};

// return redirect(url, 302);
inline Response redirect(std::string url, int status = 307) {
  Response out(status);
  out.location = std::move(url);
  return out;
}

// The query values of a request, as a struct with fields(). Read them with -> : `page->limit`.
template <class T> struct Query {
  T value{};
  const T* operator->() const { return &value; }
  const T& operator*() const { return value; }
};

namespace detail {

// Why this message in one place: every way of writing a wrong handler ends here, and the compiler prints this text.
template <class> inline constexpr bool not_a_handler = false;

template <class T> struct is_query : std::false_type {};
template <class T> struct is_query<Query<T>> : std::true_type {};

template <class T> inline constexpr bool is_body =
    HasFields<T> || std::is_same_v<T, Json> || is_vector<T>::value || is_text_map<T>::value;
template <class T> inline constexpr bool is_path = !is_body<T> && !is_query<T>::value && !std::is_same_v<T, Request>;

// The parameter types of a lambda or a function.
template <class F> struct Signature;
template <class C, class R, class... Args> struct Signature<R (C::*)(Args...) const> {
  using Result = R;
  using Values = std::tuple<std::remove_cvref_t<Args>...>;
};
template <class C, class R, class... Args> struct Signature<R (C::*)(Args...)> : Signature<R (C::*)(Args...) const> {};
template <class R, class... Args> struct Signature<R (*)(Args...)> {
  using Result = R;
  using Values = std::tuple<std::remove_cvref_t<Args>...>;
};
template <class F> consteval bool has_call_operator() { return requires { &F::operator(); }; }

// What `describe` says about one parameter: {"in": "path" | "query" | "body" | "request", "spec": ...}.
template <class T> Json describe_parameter() {
  if constexpr (std::is_same_v<T, Request>) return {{"in", "request"}};
  else if constexpr (is_query<T>::value) return {{"in", "query"}, {"spec", describe_type<decltype(T::value)>()}};
  else if constexpr (is_body<T>) return {{"in", "body"}, {"spec", describe_type<T>()}};
  else return {{"in", "path"}, {"spec", describe_type<T>()}};
}

Request read_request(const Json& message);

// One argument of the handler from the checked values of the message.
template <class T> T read_parameter(const Json& message, std::size_t& next_path) {
  if constexpr (std::is_same_v<T, Request>) return read_request(message.at("request"));
  else if constexpr (is_query<T>::value) return {message.at("query").get<decltype(T::value)>()};
  else if constexpr (is_body<T>) return message.at("body").get<T>();
  else return message.at("path").at(next_path++).get<T>();
}

// One registered route: what `describe` tells the judge, and the handler behind one plain function type.
struct Route {
  Json described;
  std::function<Response(const Json&)> run;
};

}  // namespace detail

class Router {
 public:
  // Why `status` comes before the handler: it is short, and a handler is long; after it nobody would see it.
  template <class F> void get(std::string path, F handler, Where at = Where::current()) { add("GET", std::move(path), 200, std::move(handler), at); }
  template <class F> void get(std::string path, int status, F handler, Where at = Where::current()) { add("GET", std::move(path), status, std::move(handler), at); }
  template <class F> void post(std::string path, F handler, Where at = Where::current()) { add("POST", std::move(path), 200, std::move(handler), at); }
  template <class F> void post(std::string path, int status, F handler, Where at = Where::current()) { add("POST", std::move(path), status, std::move(handler), at); }
  template <class F> void put(std::string path, F handler, Where at = Where::current()) { add("PUT", std::move(path), 200, std::move(handler), at); }
  template <class F> void put(std::string path, int status, F handler, Where at = Where::current()) { add("PUT", std::move(path), status, std::move(handler), at); }
  template <class F> void patch(std::string path, F handler, Where at = Where::current()) { add("PATCH", std::move(path), 200, std::move(handler), at); }
  template <class F> void patch(std::string path, int status, F handler, Where at = Where::current()) { add("PATCH", std::move(path), status, std::move(handler), at); }
  // Why `del`: `delete` is a word of the language.
  template <class F> void del(std::string path, F handler, Where at = Where::current()) { add("DELETE", std::move(path), 200, std::move(handler), at); }
  template <class F> void del(std::string path, int status, F handler, Where at = Where::current()) { add("DELETE", std::move(path), status, std::move(handler), at); }

  // For the harness only.
  const std::vector<detail::Route>& routes() const { return routes_; }

 private:
  template <class F> void add(const char* method, std::string path, int status, F handler, const Where& at) {
    if constexpr (std::is_pointer_v<F>) {
      add_as<detail::Signature<F>>(method, std::move(path), status, std::move(handler), at);
    } else if constexpr (detail::has_call_operator<F>()) {
      add_as<detail::Signature<decltype(&F::operator())>>(method, std::move(path), status, std::move(handler), at);
    } else {
      static_assert(detail::not_a_handler<F>, "katta: a handler is a lambda or a function with named types, not `auto`: [](std::string id, Sale body) -> Json { ... }");
    }
  }

  template <class S, class F> void add_as(const char* method, std::string path, int status, F handler, const Where& at) {
    using Values = typename S::Values;
    using Result = typename S::Result;
    static_assert(!std::is_void_v<Result>, "katta: a handler must return Json or a Response");
    static_assert(std::is_void_v<Result> || std::is_same_v<Result, Response> || std::is_convertible_v<Result, Json>,
                  "katta: a handler must return Json, something that converts to Json, or a Response");
    [&]<std::size_t... I>(std::index_sequence<I...>) {
      static_assert((0 + ... + detail::is_body<std::tuple_element_t<I, Values>>) <= 1, "katta: a handler takes one body at most");
      static_assert((0 + ... + detail::is_query<std::tuple_element_t<I, Values>>::value) <= 1, "katta: a handler takes one Query<...> at most");
      Json parameters = Json::array();
      (parameters.push_back(detail::describe_parameter<std::tuple_element_t<I, Values>>()), ...);
      routes_.push_back({
          {{"method", method}, {"path", std::move(path)}, {"status", status}, {"file", at.file_name()},
           {"line", static_cast<int>(at.line())}, {"parameters", std::move(parameters)}},
          [handler = std::move(handler), status](const Json& message) mutable -> Response {
            [[maybe_unused]] std::size_t next_path = 0;
            // Why a braced list: it is the one form C++ fills from left to right, and the path values must stay in order
            Values values{detail::read_parameter<std::tuple_element_t<I, Values>>(message, next_path)...};
            if constexpr (std::is_same_v<Result, Response>) return std::apply(handler, std::move(values));
            else return Response(status, Json(std::apply(handler, std::move(values))));
          }});
    }(std::make_index_sequence<std::tuple_size_v<Values>>{});
  }

  std::vector<detail::Route> routes_;
};

}  // namespace katta

// The reader's own: adds the routes of a server.
void setup(katta::Router& app);
