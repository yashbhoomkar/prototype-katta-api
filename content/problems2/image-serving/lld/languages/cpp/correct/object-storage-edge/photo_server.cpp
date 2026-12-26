// photo_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): each photo is one object under a random name, written only if the name is free; the CDN keeps
// a view for at most a day.
#include <algorithm>

#include "katta.h"
using namespace katta;

Blob bucket("photos");
// Why the problem's own limit: 413 must be given exactly past it.
constexpr std::size_t PHOTO_MAX = 10000;
// Why 9 bytes: 12 characters, so a random name almost never collides among billions of photos.
constexpr int NAME_BYTES = 9;
// Why a few tries: a collision is rare; a loop without a bound would never end.
constexpr int MAX_TRIES = 5;

// Why a struct: the body is declared here; the front door has already checked its types.
struct Upload {
  std::string photo;
  static auto fields() { return std::tuple(field("photo", &Upload::photo)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why: the number of letters; a letter outside English is several bytes of which only the first counts.
std::size_t letters(const std::string& text) {
  return std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

// Why only if new: the store creates the object only if the name is free, so two servers cannot share one.
std::string save(const std::string& content) {
  for (int i = 0; i < MAX_TRIES; ++i) {
    std::string image_id = random_id(NAME_BYTES);
    try {
      bucket.put(image_id, content, {.content_type = "application/json", .only_new = true});
      return image_id;
    } catch (const ObjectExists&) {
      // Why only this error is retried: any other one means the object was not written.
    }
  }
  throw std::runtime_error("no free name after several tries");
}

void setup(Router& app) {
  // Why: customers view a photo on a menu page; 200 or 404.
  app.get("/images/{image_id}", [](std::string image_id) -> Json {
    std::optional<std::string> content;
    // Why 503 for every error: only "nothing there" says the photo does not exist.
    try {
      content = bucket.get(image_id);
    } catch (const BlobError&) {
      fail(503, "unavailable");
    }
    if (!content) fail(404, "not_found");
    Json stored = Json::parse(*content);
    return {{"image_id", image_id}, {"restaurant_id", stored["restaurant_id"]}, {"photo", stored["photo"]}};
  });

  // Why: a restaurant uploads a photo and gets its name; 200, 400 or 413.
  app.post("/restaurants/{restaurant_id}/images", [](std::string restaurant_id, Upload body) -> Json {
    // Why before anything is kept: a refused photo must store nothing.
    if (body.photo.empty()) fail(400, "empty_photo");
    if (letters(body.photo) > PHOTO_MAX) fail(413, "too_large");
    // Why the restaurant travels in the object: one write keeps both, so an upload cannot end half done.
    Json content = {{"restaurant_id", restaurant_id}, {"photo", body.photo}};
    std::string image_id;
    try {
      image_id = save(content.dump());
    } catch (const BlobError&) {
      fail(503, "unavailable");
    }
    return {{"image_id", image_id}, {"restaurant_id", restaurant_id}};
  });
}
