# ZAP by Checkmarx Scanning Report

ZAP by [Checkmarx](https://checkmarx.com/).


## Summary of Alerts

| Risk Level | Number of Alerts |
| --- | --- |
| High | 0 |
| Medium | 2 |
| Low | 2 |
| Informational | 5 |




## Insights

| Level | Reason | Site | Description | Statistic |
| --- | --- | --- | --- | --- |
| Low | Warning |  | ZAP errors logged - see the zap.log file for details | 131    |
| Low | Warning |  | ZAP warnings logged - see the zap.log file for details | 4    |
| Info | Informational |  | Percentage of network failures | 49 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 2xx | 67 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 3xx | 28 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of responses with status code 4xx | 3 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type application/javascript | 20 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type application/json | 5 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type image/svg+xml | 5 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/css | 3 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/html | 49 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with content type text/plain | 16 % |
| Info | Informational | http://127.0.0.1:8080 | Percentage of endpoints with method GET | 100 % |
| Info | Informational | http://127.0.0.1:8080 | Count of total endpoints | 59    |
| Info | Informational | http://127.0.0.1:8080 | Percentage of slow responses | 10 % |




## Alerts

| Name | Risk Level | Number of Instances |
| --- | --- | --- |
| CSP: style-src unsafe-inline | Medium | Systemic |
| Content Security Policy (CSP) Header Not Set | Medium | 3 |
| Big Redirect Detected (Potential Sensitive Information Leak) | Low | 7 |
| Cookie No HttpOnly Flag | Low | Systemic |
| Authentication Request Identified | Informational | 4 |
| Information Disclosure - Sensitive Information in URL | Informational | Systemic |
| Information Disclosure - Suspicious Comments | Informational | 12 |
| Modern Web Application | Informational | Systemic |
| User Controllable HTML Element Attribute (Potential XSS) | Informational | 1 |




## Alert Detail



### [ CSP: style-src unsafe-inline ](https://www.zaproxy.org/docs/alerts/10055/)



##### Medium (High)

### Description

Content Security Policy (CSP) is an added layer of security that helps to detect and mitigate certain types of attacks. Including (but not limited to) Cross Site Scripting (XSS), and data injection attacks. These attacks are used for everything from data theft to site defacement or distribution of malware. CSP provides a set of standard HTTP headers that allow website owners to declare approved sources of content that browsers should be allowed to load on that page — covered types are JavaScript, CSS, HTML frames, fonts, images and embeddable objects such as Java applets, ActiveX, audio and video files.

* URL: http://127.0.0.1:8080
  * Node Name: `http://127.0.0.1:8080`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-N2RhMzBhNzEtZmIxYS00MTY2LThiOTgtNDgxZGM3YTg5YTdh' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en
  * Node Name: `http://127.0.0.1:8080/en`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-YmE2NDkxNzUtOGJmZi00OTNkLTk1YjgtZmUwOGY1YjBjMzk4' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/forgot-password
  * Node Name: `http://127.0.0.1:8080/en/forgot-password`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-ZThiOGM3NzEtNzU0ZS00MGE5LTgzMDQtYmNmZWFmN2U0YTNk' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/login
  * Node Name: `http://127.0.0.1:8080/en/login`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-ZTJjOWMyZGUtMDQ2MS00NThkLTgxY2ItMzI4ZTk1ZDc0YTU2' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:8080/en/magic-link
  * Node Name: `http://127.0.0.1:8080/en/magic-link`
  * Method: `GET`
  * Parameter: `Content-Security-Policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-OTdkZTYwOGMtOTgwZi00Y2Y1LWFiMGEtNmE1NGM2ZTJhNjcy' 'strict-dynamic' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https://storage.rehearsal.internal:8333; media-src 'self' blob: https://storage.rehearsal.internal:8333; font-src 'self'; connect-src 'self' https://storage.rehearsal.internal:8333; frame-src https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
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

### [ Big Redirect Detected (Potential Sensitive Information Leak) ](https://www.zaproxy.org/docs/alerts/10044/)



##### Low (Medium)

### Description

The server has responded with a redirect that seems to provide a large response. This may indicate that although the server sent a redirect it also responded with body content (which may include sensitive details, PII, etc.).

* URL: http://127.0.0.1:8080/en
  * Node Name: `http://127.0.0.1:8080/en`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 13 [/en/dashboard].
Predicted response size: 313.
Response Body Length: 120,555.`
* URL: http://127.0.0.1:8080/en/_next
  * Node Name: `http://127.0.0.1:8080/en/_next`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 27 [/en/login?returnTo=%2F_next].
Predicted response size: 327.
Response Body Length: 121,874.`
* URL: http://127.0.0.1:8080/en/dashboard
  * Node Name: `http://127.0.0.1:8080/en/dashboard`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 31 [/en/login?returnTo=%2Fdashboard].
Predicted response size: 331.
Response Body Length: 121,907.`
* URL: http://127.0.0.1:8080/en/sitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/sitemap.xml`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 33 [/en/login?returnTo=%2Fsitemap.xml].
Predicted response size: 333.
Response Body Length: 121,892.`
* URL: http://127.0.0.1:8080/fr
  * Node Name: `http://127.0.0.1:8080/fr`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 13 [/fr/dashboard].
Predicted response size: 313.
Response Body Length: 135,673.`
* URL: http://127.0.0.1:8080/fr/dashboard
  * Node Name: `http://127.0.0.1:8080/fr/dashboard`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 31 [/fr/login?returnTo=%2Fdashboard].
Predicted response size: 331.
Response Body Length: 137,025.`
* URL: http://127.0.0.1:8080/fr/sitemap.xml
  * Node Name: `http://127.0.0.1:8080/fr/sitemap.xml`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: ``
  * Other Info: `Location header URI length: 33 [/fr/login?returnTo=%2Fsitemap.xml].
Predicted response size: 333.
Response Body Length: 137,010.`


Instances: 7

### Solution

Ensure that no sensitive information is leaked via redirect responses. Redirect responses should have almost no content.

### Reference



#### CWE Id: [ 201 ](https://cwe.mitre.org/data/definitions/201.html)


#### WASC Id: 13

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
* URL: http://127.0.0.1:8080/en/dashboard
  * Node Name: `http://127.0.0.1:8080/en/dashboard`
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

* URL: http://127.0.0.1:8080/en/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/en/login (email,password)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/en/login`
* URL: http://127.0.0.1:8080/en/login%3Femail=zaproxy%2540example.com&password=ZAP&returnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (email,password,returnTo)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/en/login?returnTo=%2Fsitemap.xml`
* URL: http://127.0.0.1:8080/fr/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/fr/login (email,password)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/fr/login`
* URL: http://127.0.0.1:8080/fr/login%3Femail=zaproxy%2540example.com&password=ZAP&returnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/fr/login (email,password,returnTo)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:8080/fr/login?returnTo=%2Fsitemap.xml`


Instances: 4

### Solution

This is an informational alert rather than a vulnerability and so there is nothing to fix.

### Reference


* [ https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/ ](https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/)



#### Source ID: 3

### [ Information Disclosure - Sensitive Information in URL ](https://www.zaproxy.org/docs/alerts/10024/)



##### Informational (Medium)

### Description

The request appeared to contain sensitive information leaked in the URL. This can violate PCI and most organizational compliance policies. You can configure the list of strings for this check to add or remove values specific to your environment.

* URL: http://127.0.0.1:8080/en/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/en/login (email,password)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `zaproxy@example.com`
  * Other Info: `The URL contains email address(es).`
* URL: http://127.0.0.1:8080/en/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/en/login (email,password)`
  * Method: `GET`
  * Parameter: `password`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `The URL contains potentially sensitive information. The following string was found via the pattern: pass
password`
* URL: http://127.0.0.1:8080/en/login%3Femail=zaproxy%2540example.com&password=ZAP&returnTo=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/login (email,password,returnTo)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `zaproxy@example.com`
  * Other Info: `The URL contains email address(es).`
* URL: http://127.0.0.1:8080/fr/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/fr/login (email,password)`
  * Method: `GET`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `zaproxy@example.com`
  * Other Info: `The URL contains email address(es).`
* URL: http://127.0.0.1:8080/fr/login%3Femail=zaproxy%2540example.com&password=ZAP
  * Node Name: `http://127.0.0.1:8080/fr/login (email,password)`
  * Method: `GET`
  * Parameter: `password`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `The URL contains potentially sensitive information. The following string was found via the pattern: pass
password`

Instances: Systemic


### Solution

Do not pass sensitive information in URIs.

### Reference



#### CWE Id: [ 598 ](https://cwe.mitre.org/data/definitions/598.html)


#### WASC Id: 13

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
* URL: http://127.0.0.1:8080/_next/static/chunks/turbopack-2lihmh2pdnr2x.js
  * Node Name: `http://127.0.0.1:8080/_next/static/chunks/turbopack-2lihmh2pdnr2x.js`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `from`
  * Other Info: `The following pattern was used: \bFROM\b and was detected in likely comment: "///${encodeURIComponent(t??"ROOT")}/${e.split("/").map(encodeURIComponent).join("/")}`},k.q=function(e,t){b.call(this,`${e}${n}`", see evidence field for the suspicious comment/snippet.`
* URL: http://127.0.0.1:8080/en
  * Node Name: `http://127.0.0.1:8080/en`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `Admin`
  * Other Info: `The following pattern was used: \bADMIN\b and was detected in likely comment: "// links.\",\"desktopWin\":\"Windows 10 and 11 (installer)\",\"desktopMac\":\"macOS 12 or later (Apple silicon and Intel)\",\"de", see evidence field for the suspicious comment/snippet.`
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
* URL: http://127.0.0.1:8080/en/sitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/sitemap.xml`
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

* URL: http://127.0.0.1:8080/en
  * Node Name: `http://127.0.0.1:8080/en`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async="" nonce="YmE2NDkxNzUtOGJmZi00OTNkLTk1YjgtZmUwOGY1YjBjMzk4"></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/en/dashboard
  * Node Name: `http://127.0.0.1:8080/en/dashboard`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async="" nonce="MTM3YTIxNWItY2I4ZC00ZDczLTlhZTgtNTYxYzI4YzNkZjI0"></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/en/sitemap.xml
  * Node Name: `http://127.0.0.1:8080/en/sitemap.xml`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async="" nonce="MjFhYmVmZDktYTBhOC00MDMyLThlYWItM2Y0Yjg3ZjM5ODRk"></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/fr
  * Node Name: `http://127.0.0.1:8080/fr`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async="" nonce="ODVjN2U5MmEtZWZhMy00ZjcyLTgwM2MtNWIxYTY5Yzc3MWQ1"></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`
* URL: http://127.0.0.1:8080/robots.txt
  * Node Name: `http://127.0.0.1:8080/robots.txt`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<script src="/_next/static/chunks/1kfr4agcn-l7-.js" async=""></script>`
  * Other Info: `No links have been found while there are scripts, which is an indication that this is a modern web application.`

Instances: Systemic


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
/_next/static/chunks/42o1654g03rbm.css`


Instances: 1

### Solution

Validate all input and sanitize output it before writing to any HTML attributes.

### Reference


* [ https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html ](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html)


#### CWE Id: [ 20 ](https://cwe.mitre.org/data/definitions/20.html)


#### WASC Id: 20

#### Source ID: 3


