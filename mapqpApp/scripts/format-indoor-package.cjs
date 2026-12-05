// Keep graph nodes easy to scan, like route-points.json, while indenting metadata normally.
function formatIndoorPackage(pkg) {
  const properties = Object.entries(pkg).flatMap(([key, value]) => {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return [];
    const formatted = key === 'nodes' && Array.isArray(value) && value.every(node => Array.isArray(node) && node.length === 3)
      ? (value.length ? `[\n${value.map(node => `    [${node.map(item => JSON.stringify(item)).join(', ')}]`).join(',\n')}\n  ]` : '[]')
      : json.replace(/\n/g, '\n  ');
    return [`  ${JSON.stringify(key)}: ${formatted}`];
  });
  return `{\n${properties.join(',\n')}\n}\n`;
}

module.exports = { formatIndoorPackage };
