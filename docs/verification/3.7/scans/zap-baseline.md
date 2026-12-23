# ZAP by Checkmarx Scanning Report

ZAP by [Checkmarx](https://checkmarx.com/).


## Summary of Alerts

| Risk Level | Number of Alerts |
| --- | --- |
| High | 0 |
| Medium | 3 |
| Low | 1 |
| Informational | 4 |




## Insights

| Level | Reason | Site | Description | Statistic |
| --- | --- | --- | --- | --- |
| Low | Warning |  | ZAP errors logged - see the zap.log file for details | 112    |
| Low | Warning |  | ZAP warnings logged - see the zap.log file for details | 4    |
| Info | Informational |  | Percentage of network failures | 49 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 2xx | 74 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 3xx | 21 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 4xx | 4 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type application/javascript | 21 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type application/json | 5 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type image/svg+xml | 5 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/css | 3 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/html | 40 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/plain | 24 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with method GET | 82 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with method POST | 17 % |
| Info | Informational | http://127.0.0.1:8080 | Count of total endpoints | 57    |
| Info | Informational | http://127.0.0.1:8080 | Percentage of slow responses | 11 % |




## Alerts

| Name | Risk Level | Number of Instances |
| --- | --- | --- |
| Absence of Anti-CSRF Tokens | Medium | Systemic |
| CSP: style-src unsafe-inline | Medium | Systemic |
| Content Security Policy (CSP) Header Not Set | Medium | 3 |
| Cookie No HttpOnly Flag | Low | Systemic |
| Authentication Request Identified | Informational | 4 |
| Information Disclosure - Suspicious Comments | Informational | 12 |
| Modern Web Application | Informational | 3 |
| User Controllable HTML Element Attribute (Potential XSS) | Informational | 1 |




## Alert Detail



### [ Absence of Anti-CSRF Tokens ](https://www.zaproxy.org/docs/alerts/10202/)



##### Medium (Low)

### Description

No Anti-CSRF tokens were found in a HTML submission form.
A cross-site request forgery is an attack that involves forcing a victim to send an HTTP request to a target destination without their knowledge or intent in order to perform an action as the victim. The underlying cause is application functionality using predictable URL/form actions in a repeatable way. The nature of the attack is that CSRF exploits the trust that a web site has for a user. By contrast, cross-site scripting (XSS) exploits the trust that a user has for a web site. Like XSS, CSRF attacks are not necessarily cross-site, but they can be. Cross-site request forgery is also known as CSRF, XSRF, one-click attack, session riding, confused deputy, and sea surf.

CSRF attacks are effective in a number of situations, including:
    * The victim has an active session on the target site.
    * The victim is authenticated via HTTP auth on the target site.
    * The victim is on the same local network as the target site.

CSRF has primarily been used to perform an action against a target site using the victim's privileges, but recent techniques have been discovered to disclose information by gaining access to the response. The risk of information disclosure is dramatically increased when the target site is vulnerable to XSS, because XSS can be used as a platform for CSRF, allowing the attack to operate within the bounds of the same-origin policy.

* URL: http://127.0.0.1:8080
  * Node Name: `http://127.0.0.1:8080`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form noValidate="" class="flex flex-col gap-4" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form noValidate="" class="flex flex-col gap-4" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`
* URL: http://127.0.0.1:8080/en/login%3FreturnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (returnTo)`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form noValidate="" class="flex flex-col gap-4" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`
* URL: http://127.0.0.1:8080/en/magic-link
  * Node Name: `http://127.0.0.1:8080/en/magic-link`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form noValidate="" class="flex flex-col gap-4" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" ].`
* URL: http://127.0.0.1:8080/fr/login
  * Node Name: `http://127.0.0.1:8080/fr/login`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form noValidate="" class="flex flex-col gap-4" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`

Instances: Systemic


### Solution

Phase: Architecture and Design
Use a vetted library or framework that does not allow this weakness to occur or provides constructs that make this weakness easier to avoid.
For example, use anti-CSRF packages such as the OWASP CSRFGuard.

Phase: Implementation
Ensure that your application is free of cross-site scripting issues, because most CSRF defenses can be bypassed using attacker-controlled script.

Phase: Architecture and Design
Generate a unique nonce for each form, place the nonce into the form, and verify the nonce upon receipt of the form. Be sure that the nonce is not predictable (CWE-330).
Note that this can be bypassed using XSS.

Identify especially dangerous operations. When the user performs a dangerous operation, send a separate confirmation request to ensure that the user intended to perform that operation.
Note that this can be bypassed using XSS.

Use the ESAPI Session Management control.
This control includes a component for CSRF.

Do not use the GET method for any request that triggers a state change.

Phase: Implementation
Check the HTTP Referer header to see if the request originated from an expected page. This could break legitimate functionality, because users or proxies may have disabled sending the Referer for privacy reasons.

### Reference


* [ https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html ](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
* [ https://cwe.mitre.org/data/definitions/352.html ](https://cwe.mitre.org/data/definitions/352.html)


#### CWE Id: [ 352 ](https://cwe.mitre.org/data/definitions/352.html)


#### WASC Id: 9

#### Source ID: 3

### [ CSP: style-src unsafe-inline ](https://www.zaproxy.org/docs/alerts/10055/)



##### Medium (High)

### Description

Content Security Policy (CSP) is an added layer of security that helps to detect and mitigate certain types of attacks. Including (but not limited to) Cross Site Scripting (XSS), and data injection attacks. These attacks are used for everything from data theft to site defacement or distribution of malware. CSP provides a set of standard HTTP headers that allow website owners to declare approved sources of content that browsers should be allowed to load on that page — covered types are JavaScript, CSS, HTML frames, fonts, images and embeddable objects such as Java applets, ActiveX, audio and video files.

* URL: http://127.0.0.1:8080
  * Node Name: `http://127.0.0.1:8080`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-MzIxM2EzYWUtYTI3Mi00NWU2LThjMjgtMTdiZGZhYWRmNjIx' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-ZDRkMmZkMDctMWNmOC00ZGNhLTgwOTAtMDc4NmU3OGZkYTJh' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/login%3FreturnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (returnTo)`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-NzUxYTE1YzgtNTlmYi00YzY1LTgxZjYtOTNiNTNlZTk1YmNl' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/magic-link
  * Node Name: `http://127.0.0.1:8080/en/magic-link`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-YjVjMjcyOWItODQ2Ny00MjQwLWE0NzUtNzM1YTUyNzA4Mzhj' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/fr/login
  * Node Name: `http://127.0.0.1:8080/fr/login`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-M2IzMDhiMTItNjg0YS00NzY4LWE1ODctOGI4ZWRiNmQwYjJi' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`

Instances: Systemic


### Solution

Ensure that your web server, application server, load balancer, etc. is properly configured to set the Content-Security-Policy header.

### Reference


* [ https://www.w3.org/TR/CSP/ ](https://www.w3.org/TR/CSP/)
* [ https://caniuse.com/#search=content+security+policy ](https://caniuse.com/#search=content+security+policy)
* [ https://content-security-policy.com/ ](https://content-security-policy.com/)
* [ https://github.com/HtmlUnit/htmlunit-csp ](https://github.com/HtmlUnit/htmlunit-csp)
* [ https://web.dev/articles/csp#resource-options ](https://web.dev/articles/csp#resource-options)


#### CWE Id: [ 693 ](https://cwe.mitre.org/data/definitions/693.html)


#### WASC Id: 15

#### Source ID: 3

### [ Content Security Policy (CSP) Header Not Set ](https://www.zaproxy.org/docs/alerts/10038/)



##### Medium (High)

### Description

Content Security Policy (CSP) is an added layer of security that helps to detect and mitigate certain types of attacks, including Cross Site Scripting (XSS) and data injection attacks. These attacks are used for everything from data theft to site defacement or distribution of malware. CSP provides a set of standard HTTP headers that allow website owners to declare approved sources of content that browsers should be allowed to load on that page — covered types are JavaScript, CSS, HTML frames, fonts, images and embeddable objects such as Java applets, ActiveX, audio and video files.

* URL: http://127.0.0.1:8080/_next/static
  * Node Name: `http://127.0.0.1:8080/_next/static`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: ``
* URL: http://127.0.0.1:8080/_next/static/chunks
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: ``
* URL: http://127.0.0.1:8080/robots.txt
  * Node Name: `http://127.0.0.1:8080/robots.txt`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: ``


Instances: 3

### Solution

Ensure that your web server, application server, load balancer, etc. is configured to set the Content-Security-Policy header.

### Reference


* [ https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP ](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP)
* [ https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html ](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html)
* [ https://www.w3.org/TR/CSP/ ](https://www.w3.org/TR/CSP/)
* [ https://w3c.github.io/webappsec-csp/ ](https://w3c.github.io/webappsec-csp/)
* [ https://web.dev/articles/csp ](https://web.dev/articles/csp)
* [ https://caniuse.com/#feat=contentsecuritypolicy ](https://caniuse.com/#feat=contentsecuritypolicy)
* [ https://content-security-policy.com/ ](https://content-security-policy.com/)


#### CWE Id: [ 693 ](https://cwe.mitre.org/data/definitions/693.html)


#### WASC Id: 15

#### Source ID: 3

### [ Cookie No HttpOnly Flag ](https://www.zaproxy.org/docs/alerts/10010/)



##### Low (Medium)

### Description

A cookie has been set without the HttpOnly flag, which means that the cookie can be accessed by JavaScript. If a malicious script can be run on this page then the cookie will be accessible and can be transmitted to another site. If this is a session cookie then session hijacking may be possible.

* URL: http://127.0.0.1:8080
  * Node Name: `http://127.0.0.1:8080`
  * Method: `GET`
  * Parameter: `md_locale`
  * Attack: ``
  * Evidence: `Set-Cookie: md_locale`
  * Other Info: ``
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login`
  * Method: `GET`
  * Parameter: `md_locale`
  * Attack: ``
  * Evidence: `Set-Cookie: md_locale`
  * Other Info: ``
* URL: http://127.0.0.1:8080/fr/login
  * Node Name: `http://127.0.0.1:8080/fr/login`
  * Method: `GET`
  * Parameter: `md_locale`
  * Attack: ``
  * Evidence: `Set-Cookie: md_locale`
  * Other Info: ``
* URL: http://127.0.0.1:8080/sitemap.xml
  * Node Name: `http://127.0.0.1:8080/sitemap.xml`
  * Method: `GET`
  * Parameter: `md_locale`
  * Attack: ``
  * Evidence: `Set-Cookie: md_locale`
  * Other Info: ``
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login ()(email,password)`
  * Method: `POST`
  * Parameter: `md_locale`
  * Attack: ``
  * Evidence: `Set-Cookie: md_locale`
  * Other Info: ``

Instances: Systemic


### Solution

Ensure that the HttpOnly flag is set for all cookies.

### Reference


* [ https://owasp.org/www-community/HttpOnly ](https://owasp.org/www-community/HttpOnly)


#### CWE Id: [ 1004 ](https://cwe.mitre.org/data/definitions/1004.html)


#### WASC Id: 13

#### Source ID: 3

### [ Authentication Request Identified ](https://www.zaproxy.org/docs/alerts/10111/)



##### Informational (High)

### Description

The given request has been identified as an authentication request. The 'Other Info' field contains a set of key=value lines which identify any relevant fields. If the request is in a context which has an Authentication Method set to "Auto-Detect" then this rule will change the authentication to match the request identified.

* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login ()(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/en/login`
* URL: http://127.0.0.1:8080/en/login%3FreturnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (returnTo)(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/en/login?returnTo=%2Fsitemap.xml`
* URL: http://127.0.0.1:8080/fr/login
  * Node Name: `http://127.0.0.1:8080/fr/login ()(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/fr/login`
* URL: http://127.0.0.1:8080/fr/login%3FreturnTo=%252Fbrand
  * Node Name: `http://127.0.0.1:8080/fr/login (returnTo)(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/fr/login?returnTo=%2Fbrand`


Instances: 4

### Solution

This is an informational alert rather than a vulnerability and so there is nothing to fix.

### Reference


* [ https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/ ](https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/)



#### Source ID: 3

### [ Information Disclosure - Suspicious Comments ](https://www.zaproxy.org/docs/alerts/10027/)



##### Informational (Low)

### Description

The response appears to contain suspicious comments which may help an attacker.

* URL: http://127.0.0.1:8080
  * Node Name: `http://127.0.0.1:8080`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/_next/static/chunks/1kfr4agcn-l7-.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/1kfr4agcn-l7-.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `from`
  * Other Info: `The following pattern was used: \bFROM\b and was detected in likely comment: "//g,"_").replace(/=/g,"")}function ax(a){let b=a.replace(/^0x/,"");if(b.length%2!=0)throw Error("Invalid hex string length");let", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/_next/static/chunks/1snkkd417coty.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/1snkkd417coty.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `query`
  * Other Info: `The following pattern was used: \bQUERY\b and was detected in likely comment: "//nextjs.org/docs/messages/failed-to-find-server-action`);let E=k.headers.get("x-action-redirect"),[G,H]=E?.split(";")||[];switc", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/_next/static/chunks/36qwzsbaqj5mx.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/36qwzsbaqj5mx.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `db`
  * Other Info: `The following pattern was used: \bDB\b and was detected in likely comment: "//n":window.location.href);return{searchParams:a.searchParams,pathname:(0,r.hasBasePath)(a.pathname)?(0,q.removeBasePath)(a.path", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/_next/static/chunks/3_unjfyh3n3ld.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/3_unjfyh3n3ld.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `query`
  * Other Info: `The following pattern was used: \bQUERY\b and was detected in likely comment: "//"+(j||""),e&&"/"!==e[0]&&(e="/"+e)):j||(j=""),h&&"#"!==h[0]&&(h="#"+h),k&&"?"!==k[0]&&(k="?"+k),e=e.replace(/[?#]/g,encodeURIC", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/_next/static/chunks/turbopack-2lihmh2pdnr2x.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/turbopack-2lihmh2pdnr2x.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `from`
  * Other Info: `The following pattern was used: \bFROM\b and was detected in likely comment: "///${encodeURIComponent(t??"ROOT")}/${e.split("/").map(encodeURIComponent).join("/")}`},k.q=function(e,t){b.call(this,`${e}${n}`", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en/forgot-password
  * Node Name: `http://127.0.0.1:8080/en/forgot-password`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en/login%3FreturnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (returnTo)`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en/magic-link
  * Node Name: `http://127.0.0.1:8080/en/magic-link`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en/signup
  * Node Name: `http://127.0.0.1:8080/en/signup`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/fr/login
  * Node Name: `http://127.0.0.1:8080/fr/login`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "//.\",\"desktopWin\":\"Windows 10 et 11 (programme d'installation)\",\"desktopMac\":\"macOS 12 ou plus récent (Apple silicon et ", see evidence field for the suspicious comment/snippet.`


Instances: 12

### Solution

Remove all comments that return information that may help an attacker and fix any underlying problems they refer to.

### Reference



#### CWE Id: [ 615 ](https://cwe.mitre.org/data/definitions/615.html)


#### WASC Id: 13

#### Source ID: 3

### [ Modern Web Application ](https://www.zaproxy.org/docs/alerts/10109/)



##### Informational (Medium)

### Description

The application appears to be a modern web application. If you need to explore it automatically then the Ajax Spider may well be more effective than the standard one.

* URL: http://127.0.0.1:8080/_next/static
  * Node Name: `http://127.0.0.1:8080/_next/static`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async=""></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/_next/static/chunks
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async=""></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/robots.txt
  * Node Name: `http://127.0.0.1:8080/robots.txt`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async=""></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`


Instances: 3

### Solution

This is an informational alert and so no changes are required.

### Reference




#### Source ID: 3

### [ User Controllable HTML Element Attribute (Potential XSS) ](https://www.zaproxy.org/docs/alerts/10031/)



##### Informational (Low)

### Description

This check looks at user-supplied input in query string parameters and POST data to identify where certain HTML attribute values might be controlled. This provides hot-spot detection for XSS (cross-site scripting) that will require further review by a security analyst to determine exploitability.

* URL: http://127.0.0.1:8080/en/login%3FreturnTo=%252F_next
  * Node Name: `http://127.0.0.1:8080/en/login (returnTo)`
  * Method: `GET`
  * Parameter: `returnTo`
  * Attack: ``
  * Evidence: ``
  * Other Info: `User-controlled HTML attribute values were found. Try injecting special characters to see if XSS might be possible. The page at the following URL:

http://127.0.0.1:8080/en/login?returnTo=%2F_next

appears to include user input in:
a(n) [link] tag [href] attribute

The user input found was:
returnTo=/_next

The user-controlled value was:
/_next/static/chunks/20svvdtku2ry_.css`


Instances: 1

### Solution

Validate all input and sanitize output it before writing to any HTML attributes.

### Reference


* [ https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html ](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html)


#### CWE Id: [ 20 ](https://cwe.mitre.org/data/definitions/20.html)


#### WASC Id: 20

#### Source ID: 3


