# Test fixtures

Small, freely licensed images. No model files live in this repo.

## `iphone12pro_greyhounds.heic`

A camera-original iPhone 12 Pro HEIC (coded 4032x3024, `irot` rotation box plus EXIF Orientation 8,
capture time `2023:09:28 09:44:03`, OffsetTimeOriginal `+02:00`, GPS). Used to check that HEIC
orientation is applied exactly once. Source: <https://heic.digital/samples>
("Greyhounds looking for a table"), published "without restrictions" for testing and development.
The site gives no formal licence text; replace the file if that is not enough for you.

## `faces/<person>/N.jpg` (labelled mini-set for face models)

Three different photos of each of four people, 800 px-wide Wikimedia Commons renditions. Photos
span years and settings. The folder name is the label. Re-fetch or extend with your own photos in
the same layout (`runner faces-eval <dir>`).

| File | Source | Licence | Author |
| --- | --- | --- | --- |
| faces/obama/1.jpg | File:BarackObama2005portrait.jpg | Public domain | United States Senate |
| faces/obama/2.jpg | File:President Barack Obama.jpg | Public domain | Official White House Photo by Pete Souza |
| faces/obama/3.jpg | File:Official portrait of Barack Obama.jpg | CC BY 3.0 | Pete Souza |
| faces/biden/1.jpg | File:Joe Biden Senate Portrait from 1973.jpg | Public domain | Joe Biden |
| faces/biden/2.jpg | File:Joe Biden official portrait 2013.jpg | Public domain | David Lienemann |
| faces/biden/3.jpg | File:Joe Biden presidential portrait.jpg | Public domain | Adam Schultz |
| faces/clinton/1.jpg | File:Hillary Rodham Clinton.jpg | Public domain | United States Senate |
| faces/clinton/2.jpg | File:Hillary Clinton official Secretary of State portrait crop.jpg | Public domain | United States Department of State |
| faces/clinton/3.jpg | File:Hillary Clinton Portrait (3x4 close cropped).jpg | Public domain | United States Department of State |
| faces/merkel/1.jpg | File:Angela Merkel IMG 4162 edit.jpg | CC0 | Christoph Braun |
| faces/merkel/2.jpg | File:Angela Merkel Uni Leibzig (2008).jpg | CC0 | Pixelfehler |
| faces/merkel/3.jpg | File:Angela Merkel, Juli 2010.jpg | CC BY-SA 3.0 de | Armin Linnartz |

All at `https://commons.wikimedia.org/wiki/<File name with underscores>`.

## `scenes/*.jpg` (text-search fixtures)

| File | Source | Licence | Author |
| --- | --- | --- | --- |
| scenes/cat.jpg | File:European tabby cat looking away.jpg | CC0 | Gugalcrom123 |
| scenes/beach.jpg | File:Cloudy beach with wrack and crashing waves.jpg | CC0 | Milada Vigerova |
| scenes/snow.jpg | File:Chigmit Mountains in winter.jpg | CC0 | NPS / M. Cahill |
