// What every client of a part shares: its declaration and its one way out of the program.
#pragma once

#include <source_location>
#include <string>
#include <string_view>

#include "json.h"

namespace katta {

using Where = std::source_location;

// The base of Sql, Redis and the others: a named part of the drawing.
class Client {
 public:
  const std::string& part() const { return part_; }

 protected:
  // Why it registers itself: the arrow of each client is checked before any request runs, so the program must be able to
  // list them. That is also why a client is made at the top of the file and not inside a handler.
  Client(const char* kind, std::string part, Where at);

  // One call to the part. Throws what the part raised as its C++ class.
  Json call(const char* op, Json::Array args, const Where& at) const;
  // The same for a client whose operations are the methods of our Python one: its plain and its named arguments.
  Json ask(const char* method, Json::Array args, Json named, const Where& at) const {
    return call(method, {Json(std::move(args)), std::move(named)}, at);
  }

 private:
  const char* kind_;
  std::string part_;
};

// A text argument that remembers the line it was written on. Why: a call with any number of values after the text has no
// place for a default argument of its own, and an error must name the reader's line.
struct Text {
  std::string_view text;
  Where at;
  template <class T> requires std::convertible_to<const T&, std::string_view>
  Text(const T& text, Where at = Where::current()) : text(text), at(at) {}
};

}  // namespace katta
