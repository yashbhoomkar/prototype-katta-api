// Json: one JSON value, and the rules that turn JSON into C++ values and structs and back.
//
// Why our own and not nlohmann/json: that header alone would double the compile time of every Run. The names are its
// names (get<T>(), at, contains, value, push_back, dump, parse), so a C++ reader already knows them.
#pragma once

#include <charconv>
#include <cmath>
#include <concepts>
#include <cstdint>
#include <initializer_list>
#include <limits>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <variant>
#include <vector>

namespace katta {

class Json;

// Why a type of its own: "this JSON is not what the code asked for" is a mistake a handler may want to catch alone.
struct JsonError : std::runtime_error {
  using std::runtime_error::runtime_error;
};

namespace detail {

// Why these small tests of a type: get<T>(), the constructors and `describe` all choose by what kind of type T is.
template <class T> struct is_optional : std::false_type {};
template <class T> struct is_optional<std::optional<T>> : std::true_type {};
template <class T> struct is_vector : std::false_type {};
template <class T, class A> struct is_vector<std::vector<T, A>> : std::true_type {};
template <class T> struct is_text_map : std::false_type {};
template <class T, class C, class A> struct is_text_map<std::map<std::string, T, C, A>> : std::true_type {};
template <class T, class H, class E, class A>
struct is_text_map<std::unordered_map<std::string, T, H, E, A>> : std::true_type {};

// A struct whose fields the reader listed with `static auto fields()`. Why listed: C++20 cannot list them by itself.
template <class T> concept HasFields = requires { T::fields(); };

}  // namespace detail

class Json {
 public:
  using Array = std::vector<Json>;
  using Member = std::pair<std::string, Json>;
  // Why a list of pairs and not a map: an answer keeps the order it was written in, as a Python dict does.
  using Object = std::vector<Member>;

  Json() : value_(nullptr) {}
  Json(std::nullptr_t) : value_(nullptr) {}
  Json(const char* text) : value_(std::string(text)) {}
  Json(std::string text) : value_(std::move(text)) {}
  Json(std::string_view text) : value_(std::string(text)) {}
  Json(Array items) : value_(std::move(items)) {}
  // {{"left", 3}, {"product_id", id}}: an object, the form every answer has.
  Json(std::initializer_list<Member> members) : value_(Object(members)) {}

  // Why one constructor for all numbers: `int`, `long`, `size_t` and `long long` must all just work.
  template <class T> requires std::is_arithmetic_v<T>
  Json(T number) {
    if constexpr (std::is_same_v<T, bool>) value_ = number;
    else if constexpr (std::is_same_v<T, char>) value_ = std::string(1, number);
    else if constexpr (std::is_integral_v<T>) value_ = static_cast<std::int64_t>(number);
    else value_ = static_cast<double>(number);
  }

  // Why: `return items;` for a vector, a map, an optional or a struct with fields().
  template <class T> requires(detail::is_vector<T>::value && !std::is_same_v<T, Array>)
  Json(const T& items) {
    Array out;
    out.reserve(items.size());
    // Why the conversion is spelled out: vector<bool> hands out a stand-in, not a bool
    for (const auto& item : items) out.push_back(Json(static_cast<const typename T::value_type&>(item)));
    value_ = std::move(out);
  }
  template <class T> requires detail::is_text_map<T>::value
  Json(const T& items) {
    Object out;
    out.reserve(items.size());
    for (const auto& [key, item] : items) out.emplace_back(key, Json(item));
    value_ = std::move(out);
  }
  template <class T> requires detail::is_optional<T>::value
  Json(const T& item) : value_(nullptr) {
    if (item) *this = Json(*item);
  }
  template <detail::HasFields T>
  Json(const T& item) {
    Object out;
    std::apply([&](const auto&... f) { (out.emplace_back(f.name, Json(item.*(f.member))), ...); }, T::fields());
    value_ = std::move(out);
  }

  // Why named makers: `{}` and `{1, 2}` cannot say whether a list or an object is meant.
  static Json object() { return Json(std::initializer_list<Member>{}); }
  static Json array(std::initializer_list<Json> items = {}) { return Json(Array(items)); }

  bool is_null() const { return std::holds_alternative<std::nullptr_t>(value_); }
  bool is_bool() const { return std::holds_alternative<bool>(value_); }
  bool is_integer() const { return std::holds_alternative<std::int64_t>(value_); }
  bool is_number() const { return is_integer() || std::holds_alternative<double>(value_); }
  bool is_string() const { return std::holds_alternative<std::string>(value_); }
  bool is_array() const { return std::holds_alternative<Array>(value_); }
  bool is_object() const { return std::holds_alternative<Object>(value_); }

  // The number of items of a list or an object, 0 for null.
  std::size_t size() const;
  bool empty() const { return size() == 0; }

  // The items of a list and the members of an object. Why they refuse another kind: a loop over the wrong value would
  // otherwise silently do nothing.
  const Array& items() const;
  const Object& members() const;
  Array::const_iterator begin() const { return items().begin(); }
  Array::const_iterator end() const { return items().end(); }

  bool contains(std::string_view key) const { return find(key) != nullptr; }
  const Json& at(std::string_view key) const;
  const Json& at(std::size_t index) const;
  // Why these overloads of []: writing makes the member, reading a missing one is a mistake.
  Json& operator[](std::string_view key);
  Json& operator[](const char* key) { return (*this)[std::string_view(key)]; }
  const Json& operator[](std::string_view key) const { return at(key); }
  const Json& operator[](const char* key) const { return at(std::string_view(key)); }
  // Why a template: a plain `0` would fit both size_t and const char*, and the compiler would refuse to choose
  template <std::integral I> const Json& operator[](I index) const { return at(static_cast<std::size_t>(index)); }

  void push_back(Json item);
  void erase(std::string_view key);

  // The value as T; JsonError when it is something else or does not fit.
  template <class T> T get() const;
  // The member `key` as T, or `fallback` when it is missing or null.
  template <class T> T value(std::string_view key, T fallback) const {
    const Json* found = find(key);
    return found && !found->is_null() ? found->get<T>() : fallback;
  }
  std::string value(std::string_view key, const char* fallback) const { return value(key, std::string(fallback)); }

  std::string dump() const;
  static Json parse(std::string_view text);

  bool operator==(const Json& other) const = default;

 private:
  const Json* find(std::string_view key) const;
  // Why outside the template: its text is the same for every T, and each copy would make the program larger
  [[noreturn]] void wrong(const char* wanted) const;
  std::int64_t whole(std::int64_t low, std::int64_t high) const;
  double real() const;

  std::variant<std::nullptr_t, bool, std::int64_t, double, std::string, Array, Object> value_;
};

template <class T> T Json::get() const {
  if constexpr (std::is_same_v<T, Json>) {
    return *this;
  } else if constexpr (std::is_same_v<T, bool>) {
    if (const auto* b = std::get_if<bool>(&value_)) return *b;
    wrong("true or false");
  } else if constexpr (std::is_integral_v<T>) {
    // Why the range: 3000000000 read into an int would silently become a negative number
    using Limits = std::numeric_limits<T>;
    constexpr bool wide = sizeof(T) >= sizeof(std::int64_t);
    return static_cast<T>(whole(std::is_unsigned_v<T> ? 0 : wide ? INT64_MIN : static_cast<std::int64_t>(Limits::min()),
                                wide ? INT64_MAX : static_cast<std::int64_t>(Limits::max())));
  } else if constexpr (std::is_floating_point_v<T>) {
    return static_cast<T>(real());
  } else if constexpr (std::is_same_v<T, std::string>) {
    if (const auto* s = std::get_if<std::string>(&value_)) return *s;
    wrong("text");
  } else if constexpr (detail::is_optional<T>::value) {
    if (is_null()) return std::nullopt;
    return get<typename T::value_type>();
  } else if constexpr (detail::is_vector<T>::value) {
    if (!is_array()) wrong("a list");
    T out;
    out.reserve(size());
    for (const Json& item : items()) out.push_back(item.get<typename T::value_type>());
    return out;
  } else if constexpr (detail::is_text_map<T>::value) {
    if (!is_object()) wrong("an object");
    T out;
    for (const auto& [key, item] : members()) out.emplace(key, item.template get<typename T::mapped_type>());
    return out;
  } else if constexpr (detail::HasFields<T>) {
    if (!is_object()) wrong("an object");
    T out{};
    std::apply([&](const auto&... f) { (f.read(*this, out), ...); }, T::fields());
    return out;
  } else {
    static_assert(detail::HasFields<T>,
                  "katta: this type cannot be read from JSON. Use int, long long, double, bool, std::string, Json, "
                  "std::vector, std::map<std::string, T>, std::optional, or a struct with `static auto fields()`.");
  }
}

namespace detail {

// The name of a struct as the reader wrote it, for messages ("... instance of Sale").
template <class T> std::string type_name() {
  // Why from the function's own name: it is the one place the compiler spells a type out without extra code
  std::string_view text = __PRETTY_FUNCTION__;
  const auto from = text.find("T = ") + 4;
  text = text.substr(from, text.find_first_of(";]", from) - from);
  const auto last = text.rfind("::");
  return std::string(last == std::string_view::npos ? text : text.substr(last + 2));
}

// What the front door must check about a type (section "describe" of the bridge): {"type": "int", "ge": ..., ...}.
template <class T> Json describe_type() {
  if constexpr (std::is_same_v<T, Json>) {
    return {{"type", "any"}};
  } else if constexpr (is_optional<T>::value) {
    Json inner = describe_type<typename T::value_type>();
    inner["optional"] = true;
    return inner;
  } else if constexpr (std::is_same_v<T, bool>) {
    return {{"type", "bool"}};
  } else if constexpr (std::is_integral_v<T>) {
    // Why the limits of the type: a number that does not fit is the caller's mistake (422), not a crash of the handler
    if constexpr (sizeof(T) >= sizeof(std::int64_t))
      return {{"type", "int"}, {"ge", std::is_unsigned_v<T> ? std::int64_t{0} : INT64_MIN}, {"le", INT64_MAX}};
    else
      return {{"type", "int"},
              {"ge", static_cast<std::int64_t>(std::numeric_limits<T>::min())},
              {"le", static_cast<std::int64_t>(std::numeric_limits<T>::max())}};
  } else if constexpr (std::is_floating_point_v<T>) {
    return {{"type", "float"}};
  } else if constexpr (std::is_same_v<T, std::string>) {
    return {{"type", "str"}};
  } else if constexpr (is_vector<T>::value) {
    return {{"type", "list"}};
  } else if constexpr (is_text_map<T>::value) {
    return {{"type", "dict"}};
  } else if constexpr (HasFields<T>) {
    Json fields = Json::array();
    std::apply([&](const auto&... f) { (fields.push_back(f.describe()), ...); }, T::fields());
    return {{"type", "model"}, {"name", type_name<T>()}, {"fields", std::move(fields)}};
  } else {
    static_assert(HasFields<T>,
                  "katta: a handler cannot take this type. Use int, long long, double, bool, std::string, Json, "
                  "std::vector, std::map<std::string, T>, std::optional, or a struct with `static auto fields()`.");
  }
}

}  // namespace detail

// One listed field of a struct: its JSON name, the member, and the limits the front door checks before the handler runs.
template <class Struct, class Member> struct Field {
  const char* name;
  Member Struct::*member;
  Json rules = Json::object();
  std::optional<Member> fallback = std::nullopt;

  // Why each returns the field: limits are written one after another, `field("count", &Sale::count).min(1)`.
  Field length(int min_length, int max_length) const {
    return with("min_length", min_length).with("max_length", max_length);
  }
  Field min(double lowest) const { return with("ge", number(lowest)); }
  Field max(double highest) const { return with("le", number(highest)); }
  Field pattern(const char* regex) const { return with("pattern", regex); }
  // The value of a field that is not sent. An std::optional needs none: it is then empty.
  Field or_else(Member value) const {
    Field out = *this;
    out.fallback = std::move(value);
    return out;
  }

  // The field as `describe` sends it.
  Json describe() const {
    Json out = detail::describe_type<Member>();
    out["name"] = name;
    // Why min and max may only narrow: the type's own limits must hold too
    for (const auto& [key, limit] : rules.members()) {
      if (key == "ge" && out.contains("ge") && out.at("ge").get<double>() > limit.template get<double>()) continue;
      if (key == "le" && out.contains("le") && out.at("le").get<double>() < limit.template get<double>()) continue;
      out[key] = limit;
    }
    if (fallback) out["default"] = Json(*fallback);
    else if constexpr (detail::is_optional<Member>::value) out["default"] = nullptr;
    return out;
  }

  // Fill the member of `into` from an object. Why missing is allowed here: Json::get is also used by the reader on JSON
  // that no front door has checked.
  void read(const Json& from, Struct& into) const {
    if (from.contains(name)) into.*member = from.at(name).template get<Member>();
    else if (fallback) into.*member = *fallback;
    else if constexpr (!detail::is_optional<Member>::value) throw JsonError(std::string("the field \"") + name + "\" is missing");
  }

 private:
  Field with(const char* key, Json limit) const {
    Field out = *this;
    out.rules[key] = std::move(limit);
    return out;
  }
  // Why: `.min(1)` must read "greater than or equal to 1" in the 422, not "1.0"
  static Json number(double n) {
    return std::is_integral_v<Member> || n == std::floor(n) ? Json(static_cast<std::int64_t>(n)) : Json(n);
  }
};

// field("order_id", &Sale::order_id): one line of a struct's `fields()`.
template <class Struct, class Member> Field<Struct, Member> field(const char* name, Member Struct::*member) {
  return {name, member};
}

}  // namespace katta
