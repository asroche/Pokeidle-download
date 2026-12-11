# Assistente Idle (download)

Só os arquivos de que o Assistente Idle precisa para rodar no Windows (versão 1.0.27).
O projeto completo, com testes, versões antigas, app Android e servidor, fica em outro repositório.

## Como instalar

1. Instale o **Node.js 24 LTS**: https://nodejs.org (é só avançar no instalador).
2. Nesta página, clique em **Code → Download ZIP**.
3. Extraia o ZIP inteiro para uma pasta, por exemplo `C:\Assistente-Idle`. Não rode nada de dentro do ZIP.
4. Dê dois cliques em **`Abrir Assistente Idle.bat`**.
   Na primeira vez ele baixa o Electron (o motor do app, uns 100 MB). Depois abre direto.

Para rodar as 4 contas sem janela, gastando pouca memória, use **`Abrir Assistente Idle Eco (1 Processo).bat`**.

## O que tem aqui

| Arquivo ou pasta | Para que serve |
| --- | --- |
| `Abrir Assistente Idle.bat` | Abre o app (Hub). |
| `Abrir Assistente Idle Eco (1 Processo).bat` | Modo Eco: as 4 contas em segundo plano, sem janela. |
| `Restaurar Config Assistente Idle.bat` | Volta a configuração das contas de um backup. |
| `src/` | Código do app. |
| `assets/` | Ícones e imagens. |
| `dist/pokebot.user.js` | Script usado dentro do jogo. |
| `headless-farm.mjs` | Farm de uma conta pela linha de comando. |
| `package.json`, `package-lock.json` | Lista do que o app precisa baixar (Electron). |

Suas sessões e configurações ficam em `%LOCALAPPDATA%\Assistente Idle`, fora desta pasta.
