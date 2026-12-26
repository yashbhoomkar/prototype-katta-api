// renew_worker.cpp -- the worker that renews the members of a day. Copies are set on the canvas.
// Sample (wrong): a run also renews the members who were due before its day.
#include "katta.h"
#include "renewals.h"
using namespace katta;

// Why made here, at the top: one client for each copy of the worker.
Sql db("renew_db");
MemberStore store(db);
Memberships memberships(store);

// Why a repeat is harmless: a renewed row no longer has this day.
void on_message(const Message& msg) { memberships.renew(*as_day(msg.json()["day"].get<std::string>())); }
