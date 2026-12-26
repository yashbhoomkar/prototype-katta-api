// like_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the number, adds one and writes it back.
#include "katta.h"
using namespace katta;

Sql db("like_db");

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why the number moves only if a row was written: liking twice counts once.
  app.put("/photos/{photo_id}/likes/{person_id}", [](std::string photo_id, std::string person_id) -> Json {
    try {
      auto tx = db.begin();
      if (tx.exec("INSERT INTO likes (photo_id, person_id) VALUES ($1, $2) "
                  "ON CONFLICT (photo_id, person_id) DO NOTHING",
                  photo_id, person_id)) {
        // The flaw: the number is read and then written, so two people who like at once can be counted once.
        auto row = tx.query_one("SELECT likes FROM photos WHERE photo_id = $1", photo_id);
        long long number = row ? row->get<long long>("likes") : 0;
        tx.exec("INSERT INTO photos (photo_id, likes) VALUES ($1, $2) "
                "ON CONFLICT (photo_id) DO UPDATE SET likes = EXCLUDED.likes", photo_id, number + 1);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"liked", true}};
  });

  // Why the number moves only if a row was removed: taking back twice takes one off.
  app.del("/photos/{photo_id}/likes/{person_id}", [](std::string photo_id, std::string person_id) -> Json {
    try {
      auto tx = db.begin();
      if (tx.exec("DELETE FROM likes WHERE photo_id = $1 AND person_id = $2", photo_id, person_id)) {
        tx.exec("UPDATE photos SET likes = likes - 1 WHERE photo_id = $1", photo_id);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"liked", false}};
  });

  // Why one query for both: one trip to the database, and each part is one lookup by key.
  app.get("/photos/{photo_id}/likes/{viewer}", [](std::string photo_id, std::string viewer) -> Json {
    try {
      auto row = db.query_one("SELECT COALESCE((SELECT likes FROM photos WHERE photo_id = $1), 0), "
                              "EXISTS (SELECT 1 FROM likes WHERE photo_id = $2 AND person_id = $3)",
                              photo_id, photo_id, viewer);
      return {{"count", row->get<long long>(0)}, {"liked_by_viewer", row->get<bool>(1)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
