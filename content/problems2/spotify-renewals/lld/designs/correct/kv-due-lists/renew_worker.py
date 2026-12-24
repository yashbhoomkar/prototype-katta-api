# renew_worker.py -- the worker that renews the members of a day. Copies are set on the canvas.
# Sample (correct): key-value; one list of due members is gone through.
import json
from datetime import date, timedelta

from katta import Key, kv
from katta import ClientError

members = kv("members")
due = kv("due")


def month_after(day, anchor):
    """Why the anchor: a member who started on the 31st pays on the last day of short months and on the 31st again."""
    year, month = day.year + (day.month == 12), day.month % 12 + 1
    last = (date(year + (month == 12), month % 12 + 1, 1) - timedelta(days=1)).day
    return date(year, month, min(anchor, last))


def anchors(day):
    """The start days of the members who can be due on `day`. Why more than one on a month's last day: 31 is paid on the 28th of February."""
    if (day + timedelta(days=1)).day == 1:
        return range(day.day, 32)
    return [day.day]


def renew(member_id, day, part):
    """Moves one member to next month. Why the condition: two runs of one day renew once."""
    member = members.get_item(Key={"member_id": member_id}, ConsistentRead=True).get("Item")
    # Why the entry stays without a member: the join may still be on its way.
    if member is None:
        return
    paid = member["paid_until"]
    if paid == day and not member["cancelled"]:
        paid = month_after(date.fromisoformat(day), int(member["anchor"])).isoformat()
        # Why the next entry first: a worker that stops here does it again, and the member keeps an entry.
        due.put_item(Item={"list": f"{paid}#{part}", "member_id": member_id})
        try:
            members.update_item(Key={"member_id": member_id}, UpdateExpression="SET paid_until = :n",
                                ConditionExpression="paid_until = :d AND cancelled = :f",
                                ExpressionAttributeValues={":n": paid, ":d": day, ":f": False})
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            return
    due.delete_item(Key={"list": f"{day}#{part}", "member_id": member_id})


def on_message(msg):
    """Why page by page: a list of a big day does not fit in one answer."""
    job = json.loads(msg["Body"])
    wanted = {"KeyConditionExpression": Key("list").eq(f"{job['day']}#{job['part']}"), "ConsistentRead": True}
    while True:
        page = due.query(**wanted)
        for item in page["Items"]:
            renew(item["member_id"], job["day"], job["part"])
        if "LastEvaluatedKey" not in page:
            return
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
