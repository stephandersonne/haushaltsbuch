# Haushaltsbuch

Persönliche Web-App für Einnahmen, Fixkosten, flexible Ausgaben und den Abgleich mit dem ING-Kontoauszug (CSV).

- Läuft im Browser auf Rechner und Handy, lässt sich als App auf den Homescreen legen und funktioniert offline.
- Daten liegen in Firebase Firestore und sind nur nach Anmeldung erreichbar (Zugriff per Firestore-Regeln auf eine Adresse beschränkt).
- In diesem Repository liegt nur der Programmcode, keine Finanzdaten.

Aufbau: `index.html`, `app.js`, `style.css`, `sw.js` (Offline-Cache), `lib/` (Firebase Web SDK 13.5.1).
