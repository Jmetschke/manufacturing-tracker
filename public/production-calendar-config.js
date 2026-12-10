(() => {
  const hijnxBatchOptions = [
    "Alpha Chunk - 1pk",
    "Alpha Chunk - 2pk",
    "Chill Chunk - 1pk",
    "Chill Chunk - 2pk",
    "Hijnx Sampler Medley Bag",
    "Hijnx Shooter - Sour Blue Razz 2oz",
    "Hijnx Shooter - Triple Citrus",
    "Hijnx Shooter - Watermelon",
    "MiNi's Chunks - 10pk",
    "Micro Dots",
    "Pheotera 2oz Stick",
    "Hijnx 1oz Stick",
    "Rex Chunk - 2pk",
    "Sleep Chunk - 1pk",
    "Sleep Chunk - 2pk",
    "Sugar Free MiNi's - 10pk",
    "Whoopie Hi",
    "Zuul Chunk - 2pk"
  ];
  const sbBatchOptions = [
    "Snackbar Vape - Cherry Pomegranate Lemon 2g",
    "Snackbar Vape - Grape Crush",
    "Snackbar Vape - Lemon Yuzu",
    "Snackbar Vape - Mango Magic",
    "Snackbar Vape - Peach Passion Fruit 2g",
    "Snackbar Vape - Strawberry Dragonfruit 2g",
    "Snackbar Vape - Watermelon Lychee 1g"
  ];
  const batchChecklistItems = [
    { key: "cooking", label: "Cooking" },
    { key: "postCookingProcessing", label: "Post cooking processing" },
    { key: "packaging", label: "Packaging" },
    { key: "sealed", label: "Sealed" },
    { key: "counted", label: "Counted" },
    { key: "finalCountEnteredMetrc", label: "Final count entered in Metrc" }
  ];

  const chunkBatchTaskTemplate = [
    { order: 1, task: "Depositing (truffly)" },
    { order: 2, task: "Nerding" },
    { order: 3, task: "Popping" },
    { order: 4, task: "Sugaring" },
    { order: 5, task: "Packaging" },
    { order: 6, task: "Sealing" },
    { order: 7, task: "Counting (5's)" },
    { order: 8, task: "Bagging (20's)" }
  ];
  const miniBatchTaskTemplate = [
    { order: 1, task: "Depositing (muffly)" },
    { order: 1, task: "Depositing (truffly)" },
    { order: 2, task: "Nerding" },
    { order: 3, task: "Popping" },
    { order: 4, task: "Sugaring" },
    { order: 5, task: "Packaging" },
    { order: 6, task: "Sealing" },
    { order: 7, task: "Counting (5's)" },
    { order: 8, task: "Bagging (20's)" }
  ];
  const shooterBatchTaskTemplate = [
    { order: 1, task: "Filling (Filling Machine)" },
    { order: 2, task: "Capping (shooters)" },
    { order: 3, task: "Seal-Stickering (shooters)" },
    { order: 4, task: "Bagging (10's)" }
  ];
  const sbVapeBatchTaskTemplate = [
    { order: 1, task: "Filling (SB Vapes)" },
    { order: 2, task: "Capping (SB Vapes)" },
    { order: 3, task: "SB Sealing" },
    { order: 4, task: "Counting (SB 5's)" },
    { order: 5, task: "Bagging (SB 25's)" }
  ];
  const batchTaskTemplatesByItem = {
    "Micro Dots (50-piece packs)": [
      { order: 1, task: "Popping" },
      { order: 2, task: "Packaging" },
      { order: 3, task: "Sealing" },
      { order: 4, task: "Counting (5's)" },
      { order: 5, task: "Bagging (20's)" }
    ],
    "RSO Whoopie Hi": [
      { order: 1, task: "Depositing (Beldos)" },
      { order: 2, task: "Packaging" },
      { order: 3, task: "Sealing" },
      { order: 4, task: "Counting (5's)" },
      { order: 5, task: "Bagging (10's)" }
    ],
    "Big Stick": [
      { order: 1, task: "Filling (Filling Machine)" },
      { order: 2, task: "Capping (Topicals)" },
      { order: 3, task: "Packaging" },
      { order: 4, task: "Sealing" },
      { order: 5, task: "Bagging (5's)" }
    ],
    "Small Stick": [
      { order: 1, task: "Capping (Topicals)" },
      { order: 2, task: "Packaging" },
      { order: 3, task: "Sealing" },
      { order: 4, task: "Counting (5's)" },
      { order: 5, task: "Bagging (20's)" }
    ],
    "Tiny Stick": [
      { order: 1, task: "Tiny Stick Filling (tray)" },
      { order: 2, task: "Capping (Topicals)" },
      { order: 3, task: "Packaging" },
      { order: 4, task: "Sealing" },
      { order: 5, task: "Counting (5's)" },
      { order: 6, task: "Bagging (20's)" }
    ],
    "Space Chunk OG 1 chunk (pcs)": chunkBatchTaskTemplate,
    "Space Chunk ALPHA OG 2 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk REX OG 1 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk REX OG 2 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk ZUUL OG 1 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk ZUUL OG 2 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk 1 chunk CBD 50mg 1-1 (pcs)": chunkBatchTaskTemplate,
    "Space Chunks CBD 2 chunks 1-1 (units)": chunkBatchTaskTemplate,
    "Space Chunk CBN 1 chunk (pcs)": chunkBatchTaskTemplate,
    "Space Chunk CBN 2 chunk (units)": chunkBatchTaskTemplate,
    "Space Chunk Mini 10 chunk (units)": miniBatchTaskTemplate,
    "Space Chunk SUGAR FREE 10pk (units)": miniBatchTaskTemplate,
    "Space Chunk SUGAR FREE 2pk (units)": chunkBatchTaskTemplate,
    "Shooters Triple Citrus": shooterBatchTaskTemplate,
    "Shooters Sour Watermelon": shooterBatchTaskTemplate,
    "Shooters Sour Blu Raz": shooterBatchTaskTemplate,
    "Grape 1g": sbVapeBatchTaskTemplate,
    "Mango 1g": sbVapeBatchTaskTemplate,
    "Lemon 1g": sbVapeBatchTaskTemplate,
    "Watermelon 1g": sbVapeBatchTaskTemplate,
    "Cherry 2g": sbVapeBatchTaskTemplate,
    "Strawberry 2g": sbVapeBatchTaskTemplate,
    "Peach 2g": sbVapeBatchTaskTemplate
  };
  const productionBatchItemAliases = {
    "Alpha Chunk - 1pk": "Space Chunk OG 1 chunk (pcs)",
    "Alpha Chunk - 2pk": "Space Chunk ALPHA OG 2 chunk (units)",
    "Chill Chunk - 1pk": "Space Chunk CBN 1 chunk (pcs)",
    "Chill Chunk - 2pk": "Space Chunk CBN 2 chunk (units)",
    "Hijnx Shooter - Sour Blue Razz 2oz": "Shooters Sour Blu Raz",
    "Hijnx Shooter - Triple Citrus": "Shooters Triple Citrus",
    "Hijnx Shooter - Watermelon": "Shooters Sour Watermelon",
    "MiNi's Chunks - 10pk": "Space Chunk Mini 10 chunk (units)",
    "Micro Dots": "Micro Dots (50-piece packs)",
    "Rex Chunk - 2pk": "Space Chunk REX OG 2 chunk (units)",
    "Sleep Chunk - 1pk": "Space Chunk CBN 1 chunk (pcs)",
    "Sleep Chunk - 2pk": "Space Chunk CBN 2 chunk (units)",
    "Sugar Free MiNi's - 10pk": "Space Chunk SUGAR FREE 10pk (units)",
    "Whoopie Hi": "RSO Whoopie Hi",
    "Zuul Chunk - 2pk": "Space Chunk ZUUL OG 2 chunk (units)",
    "Snackbar Vape - Cherry Pomegranate Lemon 2g": "Cherry 2g",
    "Snackbar Vape - Grape Crush": "Grape 1g",
    "Snackbar Vape - Lemon Yuzu": "Lemon 1g",
    "Snackbar Vape - Mango Magic": "Mango 1g",
    "Snackbar Vape - Peach Passion Fruit 2g": "Peach 2g",
    "Snackbar Vape - Strawberry Dragonfruit 2g": "Strawberry 2g",
    "Snackbar Vape - Watermelon Lychee 1g": "Watermelon 1g"
  };
  const nonProductionBatchItemNames = new Set(["Delivery Order", "Swag"]);


  const config = { hijnxBatchOptions, sbBatchOptions, batchChecklistItems,
    batchTaskTemplatesByItem, productionBatchItemAliases, nonProductionBatchItemNames, sbVapeBatchTaskTemplate };
  if (typeof module === "object" && module.exports) module.exports = config;
  else window.ProductionCalendarConfig = config;
})();
