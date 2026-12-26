// square_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one row for each driver, read through an index by square.
#include "katta.h"
using namespace katta;

Sql db("square_db");
// Why 100: the most drivers in one answer.
constexpr int MOST = 100;

// Why any object: the body has no declared fields.
using Body = std::map<std::string, Json>;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// One number of a square. Why the text of the number is compared: "05" would be a second name of one square.
int coordinate(const std::string& text) {
  if (text.empty() || text.size() > 4 || text.find_first_not_of("0123456789") != std::string::npos ||
      std::to_string(std::stoi(text)) != text) {
    fail(400, "invalid_square");
  }
  return std::stoi(text);
}

// (x, y) of a square "x_y".
std::pair<int, int> square(const std::string& text) {
  auto cut = text.find('_');
  if (cut == std::string::npos) fail(400, "invalid_square");
  return {coordinate(text.substr(0, cut)), coordinate(text.substr(cut + 1))};
}

// The square and the 8 around it. Why the range check: there is no square below 0 or above 9999.
std::vector<std::string> around(int x, int y) {
  std::vector<std::string> out;
  for (int a = x - 1; a <= x + 1; ++a) {
    for (int b = y - 1; b <= y + 1; ++b) {
      if (a >= 0 && a <= 9999 && b >= 0 && b <= 9999) out.push_back(std::to_string(a) + "_" + std::to_string(b));
    }
  }
  return out;
}

void setup(Router& app) {
  // Why one upsert: the driver has one row, so a move leaves the old square in the same step.
  app.put("/drivers/{driver_id}/square", [](std::string driver_id, Body body) -> Json {
    auto sent = body.find("square_id");
    if (sent == body.end() || !sent->second.is_string()) fail(400, "invalid_square");
    auto square_id = sent->second.get<std::string>();
    square(square_id);
    auto free = body.find("free");
    int is_free = free != body.end() && free->second.is_bool() && free->second.get<bool>() ? 1 : 0;
    try {
      db.exec("INSERT INTO drivers (driver_id, square_id, free) VALUES ($1, $2, $3) "
              "ON CONFLICT (driver_id) DO UPDATE SET square_id = EXCLUDED.square_id, free = EXCLUDED.free",
              driver_id, square_id, is_free);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"square_id", square_id}};
  });

  // Why one query for the 9 squares: one round trip, sorted and cut by the database.
  app.get("/squares/{square_id}/drivers", [](std::string square_id) -> Json {
    auto [x, y] = square(square_id);
    std::string marks;
    std::vector<Json> values;
    for (const auto& near : around(x, y)) {
      values.push_back(near);
      marks += (marks.empty() ? "$" : ", $") + std::to_string(values.size());
    }
    values.push_back(MOST);
    Json ids = Json::array();
    try {
      for (const auto& row : db.query("SELECT driver_id FROM drivers WHERE square_id IN (" + marks + ") AND free = 1 "
                                      "ORDER BY driver_id LIMIT $" + std::to_string(values.size()), values)) {
        ids.push_back(row["driver_id"]);
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"driver_ids", ids}};
  });
}
