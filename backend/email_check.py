"""Is this a usable email address? Used when an account is created.

Two checks, without sending any email:
1. The format: a proper local part, @, and a real-looking domain (labels, a TLD).
2. The domain can receive mail: it has mail servers (MX records) in DNS. This catches
   made-up domains, typos such as "gmail.con", and parked domains that only have a web
   address (the old "mail goes to the domain's own address" fallback is not accepted:
   real mail domains publish MX records). A "null MX" (the domain takes no mail) fails.

If DNS can't be reached (no network, a timeout), the address is let through rather than
blocking sign-ups; only a clear "this domain doesn't exist / takes no mail" rejects it.

Separately, common typos of big providers get a suggestion ("gmial.com" -> "gmail.com").
That is only a hint for the form; it never blocks an address.
"""

import os
import re
import threading
import time

import dns.exception
import dns.resolver

LOCAL_RE = re.compile(r"^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$")
LABEL_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
TLD_RE = re.compile(r"^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$")

DNS_TIMEOUT = 3.0  # seconds for the whole lookup
# Automated tests turn the DNS lookup off (EMAIL_DNS_CHECK=0) so they can use example.com
# addresses; the format check still applies. Never turn it off on a real server.
DNS_CHECK = os.environ.get("EMAIL_DNS_CHECK", "1") != "0"
CACHE_SECONDS = 6 * 3600

NOT_AN_EMAIL = "That doesn't look like an email address."
NO_MAIL = "That email domain doesn't exist or can't receive email. Check for a typo."

# Frequent misspellings of the big providers.
TYPOS = {
    "gmail.com": ["gmial.com", "gmai.com", "gamil.com", "gmal.com", "gmil.com", "gnail.com", "gmail.co",
                  "gmail.con", "gmail.cm", "gmail.om", "gmaill.com", "gmali.com", "gmsil.com", "gmail.comm"],
    "hotmail.com": ["hotmial.com", "hotmal.com", "hotmai.com", "hotmil.com", "hotmail.co", "hotmail.con", "hotamil.com"],
    "yahoo.com": ["yaho.com", "yahooo.com", "yhoo.com", "yahoo.co", "yahoo.con", "yaoo.com"],
    "outlook.com": ["outlok.com", "outloo.com", "outlook.co", "outlook.con", "otlook.com", "outllok.com"],
    "icloud.com": ["iclod.com", "icloud.co", "icloud.con", "icoud.com", "iclould.com"],
}
SUGGEST = {typo: right for right, typos in TYPOS.items() for typo in typos}

_cache: dict[str, tuple[float, bool]] = {}  # domain -> (checked at, accepts mail)
_cache_lock = threading.Lock()


def format_problem(email: str) -> str | None:
    """None if the address is well formed, else what to tell the user."""
    if len(email) > 254 or email.count("@") != 1:
        return NOT_AN_EMAIL
    local, domain = email.split("@")
    if not local or len(local) > 64 or not LOCAL_RE.match(local):
        return NOT_AN_EMAIL
    labels = domain.split(".")
    if len(labels) < 2 or not all(LABEL_RE.match(label) for label in labels) or not TLD_RE.match(labels[-1]):
        return NOT_AN_EMAIL
    return None


def _lookup(domain: str) -> bool | None:
    """True: takes mail. False: clearly doesn't. None: couldn't tell (DNS trouble)."""
    resolver = dns.resolver.Resolver()
    resolver.lifetime = DNS_TIMEOUT
    try:
        answer = resolver.resolve(domain, "MX")
        # "Null MX" (RFC 7505): a single MX of "." means the domain accepts no mail.
        return not all(str(r.exchange) == "." for r in answer)
    except (dns.resolver.NXDOMAIN, dns.resolver.NoAnswer):
        return False  # no such domain, or it has no mail servers
    except dns.exception.DNSException:
        return None  # timeout, no reachable name servers, ...


def domain_accepts_mail(domain: str) -> bool:
    now = time.time()
    with _cache_lock:
        cached = _cache.get(domain)
        if cached and now - cached[0] < CACHE_SECONDS:
            return cached[1]
    result = _lookup(domain)
    if result is None:
        return True  # can't tell: don't block the sign-up (and don't remember it)
    with _cache_lock:
        if len(_cache) > 10000:
            _cache.clear()
        _cache[domain] = (now, result)
    return result


def email_problem(email: str) -> str | None:
    """None if the address is usable, else a message for the user. `email` is lowercased."""
    problem = format_problem(email)
    if problem or not DNS_CHECK:
        return problem
    return None if domain_accepts_mail(email.split("@")[1]) else NO_MAIL


def suggestion(email: str) -> str | None:
    """A likely intended address for a common typo ("x@gmial.com" -> "x@gmail.com"), else None."""
    if email.count("@") != 1:
        return None
    local, domain = email.split("@")
    right = SUGGEST.get(domain)
    return f"{local}@{right}" if right else None
