# HTK for Windows — Setup, Certificate and Proxy

**Voiceover:** Microsoft David (Windows built-in TTS), synthetic narration.
**Video:** 1920x1080, 30 fps, burned captions, H.264/AAC MP4, plus separate SRT and voiceover audio.

## 1. Launch and first-run setup

- Source clip: `v1-01` (24.0s before narration extension)
- Final segment duration: 27.2s (voiceover 26.7s)

- Welcome to HTK for Windows, a local HTTP and HTTPS debugging proxy.
- When you launch the app, it automatically starts its bundled daemon and listens on port 8081 for proxy traffic, and 8090 for control.
- On first launch, the setup card shows the three things needed before HTTPS traffic can be captured: the daemon, the HTTPS certificate, and the system proxy.

## 2. System page and why the certificate is required

- Source clip: `v1-02` (28.5s before narration extension)
- Final segment duration: 36.3s (voiceover 35.8s)

- The daemon is already running. Next is the HTTPS certificate.
- HTTPS traffic is encrypted between your browser and the website. To inspect it, HTK acts as a local interception proxy: it decrypts the connection using its own local certificate authority, then re-encrypts it to the origin.
- For that to work without browser warnings, Windows must trust HTK's local root certificate.
- The certificate and private key stay on this PC under your user profile.
- The third step is the system proxy, which routes apps that use Windows proxy settings through HTK.

## 3. Trust the capture CA

- Source clip: `v1-03` (22.9s before narration extension)
- Final segment duration: 24.6s (voiceover 24.1s)

- Let's click Trust CA.
- Windows shows its standard Security Warning dialog for adding a certificate to your CurrentUser Root store.
- Confirm that the publisher is HTK2 Local Debug CA, then click Yes.
- The System page now shows Trusted, and Remove trust becomes available.
- This dialog is expected. It is Windows asking you to approve the local capture authority.

## 4. Enable the Windows system proxy

- Source clip: `v1-04` (21.4s before narration extension)
- Final segment duration: 27.6s (voiceover 27.1s)

- Now enable the system proxy.
- HTK writes the per-user WinINet proxy settings: ProxyEnable, and ProxyServer pointing HTTP and HTTPS at 127.0.0.1, port 8081.
- No administrator prompt is needed, and the status changes from Off to On.
- Apps that use the Windows system proxy, such as Edge and Chrome, now route their web traffic through HTK.

## 5. Traffic flows through the proxy

- Source clip: `v1-05` (14.8s before narration extension)
- Final segment duration: 19.4s (voiceover 18.9s)

- With the proxy on, normal traffic now flows through HTK. Here I'm filtering the capture list to httpbin.org.
- I'll send two HTTPS requests through the proxy.
- They appear live in Capture with status 200, byte size, duration, and the h2 protocol.

## 6. Inspect captured HTTPS traffic

- Source clip: `v1-06` (38.2s before narration extension)
- Final segment duration: 40.8s (voiceover 40.3s)

- Selecting a captured request opens the inspector on the right.
- Overview shows the method, URL, status, protocol, duration, and response size, followed by the timeline, automatic diagnosis, and a place for notes and tags.
- The toolbar can copy the URL, copy a cURL command, or generate code and tests in many languages.
- The Headers tab shows request and response headers. Request headers can be edited for a replay, while response headers stay read-only.
- The Body tab shows the decrypted HTTPS response in Pretty, Raw, or Hex views. The JSON tree is expandable, and Copy or Save can export it.

## 7. Cleanup and recovery

- Source clip: `v1-07` (36.1s before narration extension)
- Final segment duration: 36.1s (voiceover 28.9s)

- When you finish debugging, turn the system proxy Off from the System page.
- The registry values are restored and normal traffic no longer passes through HTK.
- You can also remove CA trust with Remove trust, which asks for Windows confirmation again.
- When the app quits normally, it disables a proxy it enabled and stops a daemon it started.
- If the app is closed unexpectedly and browsing is broken, run htk system-proxy off from the release folder to recover.

## Exact narration transcript

Welcome to HTK for Windows, a local HTTP and HTTPS debugging proxy.
When you launch the app, it automatically starts its bundled daemon and listens on port 8081 for proxy traffic, and 8090 for control.
On first launch, the setup card shows the three things needed before HTTPS traffic can be captured: the daemon, the HTTPS certificate, and the system proxy.

The daemon is already running. Next is the HTTPS certificate.
HTTPS traffic is encrypted between your browser and the website. To inspect it, HTK acts as a local interception proxy: it decrypts the connection using its own local certificate authority, then re-encrypts it to the origin.
For that to work without browser warnings, Windows must trust HTK's local root certificate.
The certificate and private key stay on this PC under your user profile.
The third step is the system proxy, which routes apps that use Windows proxy settings through HTK.

Let's click Trust CA.
Windows shows its standard Security Warning dialog for adding a certificate to your CurrentUser Root store.
Confirm that the publisher is HTK2 Local Debug CA, then click Yes.
The System page now shows Trusted, and Remove trust becomes available.
This dialog is expected. It is Windows asking you to approve the local capture authority.

Now enable the system proxy.
HTK writes the per-user WinINet proxy settings: ProxyEnable, and ProxyServer pointing HTTP and HTTPS at 127.0.0.1, port 8081.
No administrator prompt is needed, and the status changes from Off to On.
Apps that use the Windows system proxy, such as Edge and Chrome, now route their web traffic through HTK.

With the proxy on, normal traffic now flows through HTK. Here I'm filtering the capture list to httpbin.org.
I'll send two HTTPS requests through the proxy.
They appear live in Capture with status 200, byte size, duration, and the h2 protocol.

Selecting a captured request opens the inspector on the right.
Overview shows the method, URL, status, protocol, duration, and response size, followed by the timeline, automatic diagnosis, and a place for notes and tags.
The toolbar can copy the URL, copy a cURL command, or generate code and tests in many languages.
The Headers tab shows request and response headers. Request headers can be edited for a replay, while response headers stay read-only.
The Body tab shows the decrypted HTTPS response in Pretty, Raw, or Hex views. The JSON tree is expandable, and Copy or Save can export it.

When you finish debugging, turn the system proxy Off from the System page.
The registry values are restored and normal traffic no longer passes through HTK.
You can also remove CA trust with Remove trust, which asks for Windows confirmation again.
When the app quits normally, it disables a proxy it enabled and stops a daemon it started.
If the app is closed unexpectedly and browsing is broken, run htk system-proxy off from the release folder to recover.

