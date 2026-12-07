export const SAMPLE_DECK = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sample deck</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #222; }
  .slide { position: relative; width: 960px; height: 540px; margin: 12px auto; background: #fff; overflow: hidden; }
  .slide h1 { position: absolute; left: 60px; top: 50px; margin: 0; font-size: 48px; }
  .slide p { position: absolute; left: 60px; top: 150px; width: 520px; font-size: 24px; margin: 0; }
  .box { position: absolute; border-radius: 10px; }
</style>
</head>
<body>
<section class="slide">
  <h1>Hello, <em>editor</em></h1>
  <p>Double-click this text to edit it. Drag the shapes. Everything you change is written back as a minimal patch.</p>
  <div class="box" style="left: 620px; top: 80px; width: 260px; height: 160px; background: #4f46e5;"></div>
  <div class="box" style="left: 660px; top: 300px; width: 180px; height: 120px; background: #f59e0b;"></div>
</section>
<section class="slide">
  <h1>Second slide</h1>
  <p>Use the slide list, layers and properties panels.</p>
</section>
</body>
</html>
`;
