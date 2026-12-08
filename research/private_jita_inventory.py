"""Read-only Jita inventory report. No asset rows or credentials in logs/artifacts."""
import csv
import io
import os
import smtplib
import ssl
import sys
from collections import Counter
from email.message import EmailMessage

import requests

STATION = 60003760
PROFILE = "ladyguagua"
EXPECTED_NAME = "LadyGuaGua"
MAX_PAGES = 5000

class SafeError(Exception):
    pass

def inventory(session, worker, key):
    rows, seen = [], set()
    pages = None
    for page in range(1, MAX_PAGES+1):
        response = session.get(worker+"/api/trade-data", params={"profile":PROFILE,"resource":"assets","page":page}, headers={"Authorization":"Bearer "+key}, timeout=(10,60))
        if response.status_code != 200:
            raise SafeError("ASSET_HTTP_"+str(response.status_code))
        j = response.json()
        if j.get("ok") is not True or j.get("profile") != PROFILE or str(j.get("character_name","")).casefold()!=EXPECTED_NAME.casefold() or j.get("resource")!="assets" or j.get("page")!=page:
            raise SafeError("ASSET_RESPONSE_NOT_VERIFIED")
        n = j.get("pages")
        if type(n) is not int or not 1<=n<=MAX_PAGES or (pages is not None and n!=pages):
            raise SafeError("ASSET_PAGINATION_CHANGED")
        pages=n
        if not isinstance(j.get("data"),list):
            raise SafeError("ASSET_DATA_INVALID")
        for a in j["data"]:
            if not isinstance(a,dict) or any(type(a.get(k)) is not int or a[k]<=0 for k in ("item_id","type_id","location_id","quantity")) or a["item_id"] in seen:
                raise SafeError("ASSET_ROW_INVALID_OR_DUPLICATE")
            seen.add(a["item_id"])
            rows.append(a)
        if page==pages:
            return rows,pages
    raise SafeError("ASSET_PAGINATION_LIMIT")

def aggregate(rows):
    by_id={a["item_id"]:a for a in rows}
    items=Counter()
    for a in rows:
        loc=a["location_id"]
        seen={a["item_id"]}
        while loc in by_id:
            if loc in seen:
                raise SafeError("ASSET_LOCATION_CYCLE")
            seen.add(loc)
            loc=by_id[loc]["location_id"]
        if loc==STATION:
            kind="BPC" if a.get("is_blueprint_copy") is True else "other"
            items[(a["type_id"],kind)]+=a["quantity"]
    return items

def names(session, ids):
    out={}
    for start in range(0,len(ids),500):
        try:
            r=session.post("https://esi.evetech.net/latest/universe/names/",params={"datasource":"tranquility"},json=ids[start:start+500],timeout=(10,30))
            if r.status_code==200:
                for a in r.json():
                    if a.get("category")=="inventory_type":
                        out[a["id"]]=a["name"]
        except (requests.RequestException,ValueError,TypeError,KeyError):
            pass
    return out

def main():
    key=os.environ["EVE_MAIL_API_KEY"].strip()
    user=os.environ["GMAIL_SMTP_USER"].strip()
    password=os.environ["GMAIL_APP_PASSWORD"].replace(" ","").strip()
    recipient=os.environ.get("GMAIL_TO","").strip() or user
    if not key or not user or not password or recipient.casefold()!=user.casefold() or "," in user or ";" in user or "\n" in user or "\r" in user:
        raise SafeError("SELF_MAIL_CONFIG_NOT_VERIFIED")
    with requests.Session() as s:
        rows,pages=inventory(s,os.environ["EVE_TRADE_WORKER_URL"].rstrip("/"),key)
        items=aggregate(rows)
        label=names(s,sorted({i for i,k in items}))
    data=io.StringIO()
    writer=csv.writer(data)
    writer.writerow(["type_id","name_en","kind","quantity"])
    lines=[]
    for (i,k),q in sorted(items.items(),key=lambda x:(label.get(x[0][0],str(x[0][0])).casefold(),x[0][1])):
        name=label.get(i,"TYPE_"+str(i))
        # No spreadsheet formula interpretation of data from external sources.
        if name.startswith(("=","+","-","@")):
            name="'"+name
        writer.writerow([i,name,k,q])
        lines.append(f"{i} | {name} | {k} | {q}")
    msg=EmailMessage()
    msg["From"]=user
    msg["To"]=user
    msg["Subject"]="EVE Jita inventory private query 20261208"
    msg.set_content("LadyGuaGua | Jita IV - Moon 4 | Read-only ESI assets\n"
                    +f"Pages: {pages}; item groups: {len(items)}\n"
                    +"Includes nested assets; excludes active sell orders, which are a separate endpoint. BPC copies are counted, not manufacturing runs.\n\n"
                    +"\n".join(lines))
    msg.add_attachment(data.getvalue().encode("utf-8-sig"),maintype="text",subtype="csv",filename="jita_inventory.csv")
    with smtplib.SMTP_SSL("smtp.gmail.com",465,timeout=30,context=ssl.create_default_context()) as smtp:
        smtp.login(user,password)
        smtp.send_message(msg)
    print("PRIVATE_INVENTORY_DELIVERED")

if __name__=="__main__":
    try:
        main()
    except SafeError as e:
        print(str(e))
        sys.exit(2)
    except Exception as e:
        print("PRIVATE_INVENTORY_FAILED_"+type(e).__name__)
        sys.exit(2)
