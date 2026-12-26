// area_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): document database; one document for each restaurant, with an index on its squares.
#include <algorithm>

#include "katta.h"
using namespace katta;

Docs areas("areas");
// Why 2000: the largest area of the problem.
constexpr std::size_t MOST = 2000;

// Why a map: the body is looked at by hand, to answer a wrong value with the problem's own error.
using Body = std::map<std::string, Json>;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// A part of a square's name: 1 to 4 digits. Why no leading zero: "05" would be a second name of one square.
bool is_number(const std::string& part) {
  if (part.empty() || part.size() > 4 || (part.size() > 1 && part[0] == '0')) return false;
  return part.find_first_not_of("0123456789") == std::string::npos;
}

// Two numbers with one '_' between them.
bool is_square(const std::string& text) {
  const auto cut = text.find('_');
  return cut != std::string::npos && is_number(text.substr(0, cut)) && is_number(text.substr(cut + 1));
}

// The different squares of a new area, in order.
// Why all checked before any write: a refused change leaves the old area.
std::vector<std::string> area_of(const Body& body) {
  auto found = body.find("square_ids");
  if (found == body.end() || found->second.is_null()) return {};
  if (found->second.size() > MOST) fail(400, "too_large");
  auto squares = found->second.get<std::vector<std::string>>();
  for (const auto& square : squares)
    if (!is_square(square)) fail(400, "invalid_square");
  std::sort(squares.begin(), squares.end());
  squares.erase(std::unique(squares.begin(), squares.end()), squares.end());
  return squares;
}

void setup(Router& app) {
  // Why one document: it is replaced in one step, so a change is whole or not there at all.
  app.put("/restaurants/{restaurant_id}/area", [](std::string restaurant_id, Body body) -> Json {
    const auto squares = area_of(body);
    try {
      areas.update_one({{"_id", restaurant_id}}, {{"$set", {{"squares", squares}}}}, {.upsert = true});
    } catch (const DocsUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"square_count", squares.size()}};
  });

  // Why only the ids: the squares of each restaurant are not needed.
  app.get("/squares/{square_id}/restaurants", [](std::string square_id) -> Json {
    if (!is_square(square_id)) fail(400, "invalid_square");
    try {
      Json ids = Json::array();
      for (const Json& found : areas.find({{"squares", square_id}}, {.fields = {{"_id", 1}}, .sort = {{"_id", 1}}}))
        ids.push_back(found.at("_id"));
      return {{"restaurant_ids", ids}};
    } catch (const DocsUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
